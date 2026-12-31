import dotenv from "dotenv";

if (process.env.NODE_ENV !== 'production') {
  dotenv.config();
}

import express from "express";
import cors from "cors";
import { OpenAI } from "openai";
import Anthropic from '@anthropic-ai/sdk';
import fs from 'fs';
import crypto from 'crypto';
import { rateLimit } from 'express-rate-limit';
import nodemailer from 'nodemailer';
import { logInteraction, getRedisClient } from './logService.js';
import { streamClaudeResponse } from './anthropicService.js';

// Fixed JSON imports - read files instead of using import with syntax
const prompts = JSON.parse(fs.readFileSync('./prompts.json', 'utf8'));
const toolDefinition = JSON.parse(fs.readFileSync('./toolDefinition.json', 'utf8'));

import { generateImage, generateImageDalle, getImageStore, imageEventEmitter } from "./imageCreator.js";
import { getAmazonProducts } from "./toolAmazon.js";
import { getYelpBusinesses } from "./toolYelp.js";

let openai;

if (process.env.OPENAI_API_KEY) {
  openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
} else {
  console.error("❌ OPENAI_API_KEY is missing from environment variables");
  process.exit(1);
}

const anthropic = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
});

console.log("✅ Environment loaded. Anthropic key:", process.env.ANTHROPIC_API_KEY ? "Present" : "Missing");

const bypassKey = process.env.BYPASS_KEY;
const tools = toolDefinition;

const app = express();
app.set('trust proxy', 1);

// CORS configuration for production
app.use(cors({
  origin: [
    'http://localhost:3000',                    // Development
    'https://gen-ux-seven.vercel.app',          // Vercel URL
    'https://genux-production.up.railway.app'   // Allow Railway URL for testing
  ],
  credentials: true
}));

app.use(express.json());

const limiter = rateLimit({
  windowMs: 24 * 60 * 60 * 1000, // 24 hours
  max: process.env.NODE_ENV !== 'production' ? 500 : 25, // Limit each IP in production to 25 requests per windowMs
  
  message: {
    error: 'Too many requests from this IP. Please try again later.'
  },
  skip: (req, res) => {
    return req.method === 'HEAD' || (!!bypassKey && req.query.bypass === bypassKey);
  }
});

const systemPrompt01 = fs.readFileSync('systemPrompt.txt', 'utf8');
const userPrompt01 = prompts.userPrompt01;
let sessionMessages = {}; // Store messages keyed by session ID or user ID
if(!sessionMessages[999]) sessionMessages[999] = 0;
let imgID = 1000;

// Global variable for model
let currentModel = "claude-haiku-5-5";

// Set model route
// Keep in sync with the dropdown in frontend/src/components/ControlPanel.js
const allowedModels = ["claude-haiku-5-5", "claude-sonnet-5-6", "gpt-6-luna"];

app.post("/api/set-model", (req, res) => {
  const { model } = req.body;
  if (!allowedModels.includes(model)) {
    return res.status(400).json({ error: "Unknown model" });
  }
  currentModel = model;
  console.log("Model updated to:", model);
  res.json({ success: true, model });
});

const logFilePath = './logs/interaction_logs.txt';
fs.mkdirSync('./logs', { recursive: true }); // ensure the folder exists

// Log all incoming requests
app.use((req, res, next) => {
  console.log(`${req.method} ${req.url}`);
  next();
});

const transporter = nodemailer.createTransport({
  service: 'gmail',
  auth: {
    user: process.env.EMAIL_USER,
    pass: process.env.EMAIL_PASS,
  },
});

function sendEmailNotification(commentText, ipAddress) {
  const mailOptions = {
    from: process.env.EMAIL_USER,
    to: process.env.EMAIL_TO,
    subject: 'New Comment Received',
    text: `New comment:\n\n${commentText}\n\nFrom IP: ${ipAddress}`,
  };

  transporter.sendMail(mailOptions, (error, info) => {
    if (error) {
      return console.error('Email error:', error);
    }
    console.log('✅ Email sent:', info.response);
  });
}

const generateContent = async (prompt, res) => {
  if(!sessionMessages[9999]) {
    sessionMessages[9999] = 1;
  } else {
    sessionMessages[9999]++;
  };
  const sessionId = sessionMessages[9999];
  let messageList = [];

  if (!prompt) {
    return res.status(400).json({ error: "Prompt is required" });
  }

  try {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");

    console.log("New request: ", prompt);

    const sessionIds = [sessionId - 2, sessionId - 1, sessionId];

    sessionIds.forEach(id => {
      const pair = sessionMessages[id];
      if (Array.isArray(pair)) {
        messageList.push(...pair); // Flatten user+assistant pairs
      }
    });

    // Add current prompt with userPrompt01 prefix
    messageList.push({ role: "user", content: userPrompt01 + prompt });

    console.log("▶ Calling LLM with model:", currentModel);

    if (currentModel.startsWith("claude")) {
      await streamClaudeResponse({
        model: currentModel,
        prompt,
        userPrompt01,
        systemPrompt: systemPrompt01,
        messageList,
        sessionId,
        res,
        sessionMessages,
        imgIDRef: { current: 1000 },
      });
      return;
    }

    const response = await openai.chat.completions.create({
      model: currentModel,
      messages: [
        { role: "system", content: systemPrompt01 },
        ...messageList  // already includes the current user prompt with prefix
      ],

      tools,
      tool_choice: "auto",
      reasoning_effort: "none", // fast, and required for function tools on Chat Completions
      // response_format: {"type": "json_object"},
      // temperature: 0.7, // Controls randomness in the output
      // top_p: 0.9, // Controls diversity via nucleus sampling
      // max_tokens: 500,
      // presence_penalty: 0.6, // -2 to +2, Increases the likelihood of exploring new topics
      // frequency_penalty: -1, // -2 to +2, Decreases the likelihood of repeating phrases
      stream: true,
    });

    console.log("✅ OpenAI responded, starting stream...");

    let buffer = ""; // Accumulate fragments of JSON
    let fullMessage = "";
    let toolCallBuffer = null; // Buffer for tool calls

    for await (const chunk of response) {

      // console.log("📦 Raw chunk received:", JSON.stringify(chunk));

      const delta = chunk.choices[0]?.delta;
      
      // Handle tool calls
      if (delta?.tool_calls) {
        const toolCall = delta.tool_calls[0];
        if (!toolCallBuffer) {
          toolCallBuffer = {
            name: toolCall.function?.name || '',
            arguments: toolCall.function?.arguments || ''
          };
        } else {
          if (toolCall.function?.arguments) {
            toolCallBuffer.arguments += toolCall.function.arguments;
          }
        }

        // Try to parse complete function call
        try {
          const args = JSON.parse(toolCallBuffer.arguments);
          console.log("Completing function call:", toolCallBuffer.name, args);
          
          console.log("Sending wait component\n");
          res.write(`data: ${JSON.stringify({
            type: "text",
            props: {
              content: "\n Retrieving data, please wait...",
              ID: "9999",
              columns: "6"
            }
          })}\n\n`);
          if (res.flush) res.flush();

          if (toolCallBuffer.name === 'get_yelp') {
            const businesses = await getYelpBusinesses(args.query, args.location || "Seattle, WA");

            // Reuse session context and add tool results for continuation
            const productMessageList = [
              { role: "system", content: systemPrompt01 },
              ...messageList,
              { role: "user", content: `Generate UI components from these Yelp listings to respond to the user prompt: ${JSON.stringify(businesses.results)}. The original user prompt was: ${prompt}` }
            ];

            const productResponse = await openai.chat.completions.create({
              model: currentModel,
              messages: productMessageList,
              reasoning_effort: "none",
              stream: true
            });

            // Process the streaming response using the same buffer logic as the main content
            let productBuffer = "";

            console.log("Removing wait component\n");
            res.write(`data: ${JSON.stringify({
              type: "remove",
              props: {
                ID: "9999",
              }
            })}\n\n`);
            if (res.flush) res.flush();

            for await (const chunk of productResponse) {
              const content = chunk.choices[0]?.delta?.content;
              if (content) {
                productBuffer += content;
                try {
                  // Use the same JSON parsing logic as the main content stream
                  let tempBuffer = productBuffer;
                  if (tempBuffer.startsWith('[')) {
                    tempBuffer = tempBuffer.slice(1); // Remove the first character
                  }
                  if (tempBuffer.endsWith(']')) {
                    tempBuffer = tempBuffer.slice(0, -1); // Remove the last character
                  }
                  if (tempBuffer.endsWith(',')) {
                    tempBuffer = tempBuffer.slice(0, -1); // Remove the last comma
                  } else if (tempBuffer.charAt(tempBuffer.length - 2) === ',') {
                    tempBuffer = tempBuffer.slice(0, -2) + tempBuffer.slice(-1); // Remove the second-to-last comma
                  } else if (tempBuffer.charAt(tempBuffer.length - 3) === ',') {
                    tempBuffer = tempBuffer.slice(0, -3) + tempBuffer.slice(-2); // Remove the third-to-last comma
                  }
                  
                  tempBuffer = `[${tempBuffer}]`;
                  
                  try {
                    const tempParsedData = JSON.parse(tempBuffer);
                    if (Array.isArray(tempParsedData)) {
                      tempParsedData.forEach(item => {
                        if (item.type === "image") {
                          item.type = "borderImage";
                        }
                        if (item.type === "list-item" || item.type === "avatar") {
                          if (typeof imgID === "undefined" || imgID === null) {
                            imgID = 1000;
                          } else {
                            imgID++;
                          }
                          
                          item.props.imageSrc = "";
                          item.props.imageID = imgID;
                          
                          // Request image from imageCreator
                          // Generate the image and update the item's props
                          try {
                            const imageUrl = generateImage(imgID, item.props.columns, item.props.content || "a broken image");
                          } catch (error) {
                            console.error("Error generating image:", error.message);
                            item.props.imageSrc = "/img/default-image.png"; // Fallback image
                          }
                        }
                        console.log("Sending function component:\n", item);
                        res.write(`data: ${JSON.stringify(item)}\n\n`);
                        if (res.flush) res.flush();
                      });
                      productBuffer = "";
                    }
                  } catch (error) {
                    // Incomplete JSON, continue accumulating
                  }
                } catch (err) {
                  continue;
                }
              }
            }
            toolCallBuffer = null;
          }
        } catch (error) {
          // If JSON.parse fails, we don't have complete arguments yet
          if (!(error instanceof SyntaxError)) {
            console.error("Function execution error:", error);
          }
        }
      }
      
      // Handle regular content
      else if (delta?.content) {
        buffer += delta.content;
        fullMessage += delta.content;

        try {
          let tempBuffer = buffer;

          // Remove leading `[` and trailing `]` or `,` if present
          if (tempBuffer.startsWith('[')) {
            tempBuffer = tempBuffer.slice(1); // Remove the first character
          }
          if (tempBuffer.endsWith(']')) {
            tempBuffer = tempBuffer.slice(0, -1); // Remove the last character
          }
          if (tempBuffer.endsWith(',')) {
            tempBuffer = tempBuffer.slice(0, -1); // Remove the last comma
          } else if (tempBuffer.charAt(tempBuffer.length - 2) === ',') {
            tempBuffer = tempBuffer.slice(0, -2) + tempBuffer.slice(-1); // Remove the second-to-last comma
          } else if (tempBuffer.charAt(tempBuffer.length - 3) === ',') {
            tempBuffer = tempBuffer.slice(0, -3) + tempBuffer.slice(-2); // Remove the third-to-last comma
          }

          tempBuffer = `[${tempBuffer}]`; // Re-wrap in array format
          
          // Try parsing the accumulated buffer to detect valid JSON
          try {
            const tempParsedData = JSON.parse(tempBuffer);
          
            if (Array.isArray(tempParsedData)) {
              // Send each new component individually
              tempParsedData.forEach(async (item, index) => {
               
                if (item.type === "image" || item.type === "list-item" || item.type === "avatar") {
                  if (typeof imgID === "undefined" || imgID === null) {
                    imgID = 1;
                  } else {
                    imgID++;
                  }
                  
                  item.props.imageSrc = "";
                  item.props.imageID = imgID;
                  
                  // Request image from imageCreator
                  // Generate the image and update the item's props
                  try {
                    const imageUrl = generateImage(imgID, item.props.columns, item.props.content || "a broken image");
                  } catch (error) {
                    console.error("Error generating image:", error.message);
                    item.props.imageSrc = "/img/default-image.png"; // Fallback image
                  }
                }

                console.log("Sending component:\n", item);
                res.write(`data: ${JSON.stringify(item)}\n\n`);
                if (res.flush) res.flush();
              });

              buffer = ""; // Clear buffer after sending all components
            }
          } catch (error) {
            // console.error("Error parsing tempBuffer:", error.message);
          }
        } catch (err) {
          // If parsing fails, it means the data is incomplete, continue accumulating
          continue;
        }
      }
    }
    res.write("data: [DONE]\n\n"); // Signal completion
    res.end();

    logInteraction({
      type: "text",
      prompt,
      result: fullMessage,
      model: currentModel,
      ip: res.req.ip,
      id: sessionId
    });
    
    // Save full message to session store
    sessionMessages[sessionId + 1] = [
      { role: "user", content: prompt },
      { role: "assistant", content: fullMessage }
    ];

  } catch (error) {
    console.error("Streaming Error:", error.response?.status, error.response?.data || error.message);
    res.status(500).json({ error: "Failed to generate content." });
  }
// });
};

// Rate limit API calls
app.use("/api/generate", limiter);
app.use("/api/button-click", limiter);

// HEAD pre-check route for /api/generate (used for rate limit detection)
app.head("/api/generate", (req, res) => {
  const prompt = req.query.prompt;
  if (!prompt) {
    return res.status(400).end();
  }

  // Return only headers to allow client-side pre-checks
  res.status(200).end();
});

app.get("/api/generate", async (req, res) => {
  const prompt = req.query.prompt;
  if (!prompt) {
    return res.status(400).send("Prompt is required");
  }
  await generateContent(prompt, res);
});

app.post("/api/button-click", async (req, res) => {
  const { content, ID } = req.body;
  console.log("Button click attempted with content:", JSON.stringify(content), "and ID:", ID);

  if (!content || typeof content === 'object') {
    console.log("Rejected button click due to invalid content type");
    return res.status(400).json({ error: "Invalid button content" });
  }

  console.log("Button clicked with content:", content);

  try {
    const buttonPrompt = content + " with ID: " + ID + ". Generate a new UI based on this button click.";
    await generateContent(buttonPrompt, res);

    logInteraction({
      type: "button",
      prompt: buttonPrompt,
      result: "", // Or save response if needed
      model: currentModel,
      ip: req.ip,
      id: ID
    });

  } catch (error) {
    console.error("Error generating content for button click:", error.message);
    res.status(500).json({ error: "Failed to generate content for button click" });
  }
});

let clients = []; // Track connected SSE clients

// SSE endpoint to notify about new images
app.get("/api/images/stream", (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");

  // Add client to the list
  clients.push(res);

  // Remove client on disconnect
  req.on("close", () => {
    // console.log("SSE client disconnected");
    clients = clients.filter((client) => client !== res);
  });
});

// Listen for new images and notify clients
imageEventEmitter.on("newImage", (imageUrl, imgEventID) => {
  console.log("New image, notifying clients. imgID:", imgID, " imgEventID: ", imgEventID);

  // Notify all connected clients
  clients.forEach((client) => {
    client.write(`data: ${JSON.stringify({ imageUrl, imgEventID })}\n\n`);
  });
});

const commentLimiter = rateLimit({
  windowMs: 24 * 60 * 60 * 1000,
  max: 10,
  message: { error: 'Too many comments from this IP. Please try again later.' },
});

app.post("/api/comment", commentLimiter, (req, res) => {
  const { comment } = req.body;

  if (typeof comment !== "string" || comment.trim() === "" || comment.length > 5000) {
    return res.status(400).json({ error: "Comment is required" });
  }

  logInteraction({
    timestamp: new Date().toISOString(),
    type: "comment",
    prompt: comment,
    result: "",
    model: "",
    ip: req.ip,
    id: "comment"
  });

  sendEmailNotification(comment, req.ip);

  res.status(200).json({ success: true });
});

// Updated port configuration for Railway
const PORT = process.env.PORT || 4000;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on port ${PORT}`);
  console.log('PORT environment variable:', process.env.PORT);
});

// Helper to read the last N lines efficiently
async function tailLines(filePath, maxLines, chunkSize = 64 * 1024) {
  try {
    const fh = await fs.promises.open(filePath, 'r');
    try {
      const stat = await fh.stat();
      let pos = stat.size;
      let lines = [];
      let leftover = '';
      while (pos > 0 && lines.length <= maxLines) {
        const readSize = Math.min(chunkSize, pos);
        pos -= readSize;
        const { bytesRead, buffer } = await fh.read({ buffer: Buffer.alloc(readSize), position: pos });
        const chunk = buffer.slice(0, bytesRead).toString('utf8');
        const combined = chunk + leftover;
        const parts = combined.split('\n');
        leftover = parts.shift();
        for (let i = parts.length - 1; i >= 0 && lines.length < maxLines; i--) {
          const line = parts[i];
          if (line.trim().length) lines.push(line);
        }
      }
      if (lines.length < maxLines && leftover.trim().length) lines.push(leftover);
      await fh.close();
      return lines; // newest-first
    } catch (e) {
      await fh.close();
      throw e;
    }
  } catch {
    return [];
  }
}

const escapeHtml = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));

// The log viewer is off unless LOGS_PASSWORD is set; any user name works.
function requireLogsPassword(req, res, next) {
  const password = process.env.LOGS_PASSWORD;
  if (!password) return res.status(404).end();
  const [scheme, encoded] = (req.headers.authorization || "").split(" ");
  const decoded = scheme === "Basic" ? Buffer.from(encoded || "", "base64").toString() : "";
  const given = decoded.slice(decoded.indexOf(":") + 1);
  const hash = (v) => crypto.createHash("sha256").update(v).digest();
  if (decoded && crypto.timingSafeEqual(hash(given), hash(password))) return next();
  res.set("WWW-Authenticate", 'Basic realm="logs"').status(401).end();
}

const logsLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 30 });

// Async, paginated log viewer (newest first)
app.get("/logs", logsLimiter, requireLogsPassword, async (req, res) => {
  const page = Math.max(parseInt(req.query.page || '1', 10), 1);
  const pageSize = Math.min(Math.max(parseInt(req.query.pageSize || '300', 10), 50), 1000);
  const useRedis = !!process.env.REDIS_URL || process.env.USE_REDIS === '1';

  let entries = '';
  let newer = null;
  let older = null;

  if (useRedis) {
    try {
      const redis = await getRedisClient();
      if (!redis) throw new Error('Redis unreachable');
      const startIdx = (page - 1) * pageSize;
      const endIdx = startIdx + pageSize - 1;
      const items = await redis.lRange('logs', startIdx, endIdx);
      newer = page > 1 ? page - 1 : null;
      older = items.length === pageSize ? page + 1 : null;
      entries = items.map((line, index) => {
        try {
          const entry = JSON.parse(line);
          let resultFormatted;
          try { resultFormatted = JSON.stringify(JSON.parse(entry.result), null, 2); } catch { resultFormatted = entry.result || "(No result)"; }
          return `
            <div class="entry">
              <p><strong>${new Date(entry.timestamp).toLocaleString('en-US', { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true })}</strong> | <code>${escapeHtml(entry.type)}</code> | <code>${escapeHtml(entry.model)}</code> | IP: ${escapeHtml(entry.ip)}</p>
              <p><strong>${entry.type === "comment" ? "Comment" : "Prompt"}:</strong> ${escapeHtml(entry.prompt)}</p>
              ${entry.type !== "comment" ? `
                <details>
                  <summary><strong>Result (click to expand)</strong></summary>
                  <pre>${escapeHtml(resultFormatted)}</pre>
                </details>
              ` : ""}
            </div>
            <hr />
          `;
        } catch {
          return `<p>Error parsing entry ${index + 1}</p>`;
        }
      }).join('\n');
    } catch (e) {
      entries = `<p>Redis unavailable: ${escapeHtml(e.message)}</p>`;
    }
  } else {
    const needed = page * pageSize;
    const tailed = await tailLines(logFilePath, needed);
    const totalFetched = tailed.length;
    const start = Math.min((page - 1) * pageSize, totalFetched);
    const end = Math.min(start + pageSize, totalFetched);
    const pageLines = tailed.slice(start, end);
    entries = pageLines.map((line, index) => {
      try {
        const entry = JSON.parse(line);
        let resultFormatted;
        try { resultFormatted = JSON.stringify(JSON.parse(entry.result), null, 2); } catch { resultFormatted = entry.result || "(No result)"; }
        return `
          <div class="entry">
            <p><strong>${new Date(entry.timestamp).toLocaleString('en-US', { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true })}</strong> | <code>${escapeHtml(entry.type)}</code> | <code>${escapeHtml(entry.model)}</code> | IP: ${escapeHtml(entry.ip)}</p>
            <p><strong>${entry.type === "comment" ? "Comment" : "Prompt"}:</strong> ${escapeHtml(entry.prompt)}</p>
            ${entry.type !== "comment" ? `
              <details>
                <summary><strong>Result (click to expand)</strong></summary>
                <pre>${escapeHtml(resultFormatted)}</pre>
              </details>
            ` : ""}
          </div>
          <hr />
        `;
      } catch (e) {
        return `<p>Error parsing line ${index + 1}</p>`;
      }
    }).join('\n');
    newer = page > 1 ? page - 1 : null;
    older = totalFetched >= needed ? page + 1 : null;
  }
  const pager = `
    <div class="pager">
      ${newer ? `<a href=\"/logs?page=${newer}&pageSize=${pageSize}\">Newer</a>` : ''}
      ${older ? `<a href=\"/logs?page=${older}&pageSize=${pageSize}\">Older</a>` : ''}
    </div>`;

  res.send(`
    <html>
      <head>
        <title>Interaction Logs</title>
        <style>
          body { font-family: sans-serif; padding: 20px; background: #f9f9f9; }
          .entry { margin-bottom: 24px; }
          pre { background: #eee; padding: 10px; border-radius: 6px; overflow-x: auto; }
          summary { cursor: pointer; font-weight: bold; }
          code { background: #e1e1e1; padding: 2px 4px; border-radius: 3px; }
          .pager a { margin-right: 12px; }
        </style>
      </head>
      <body>
        <h1>Interaction Logs</h1>
        ${pager}
        ${entries}
      </body>
    </html>
  `);
});
