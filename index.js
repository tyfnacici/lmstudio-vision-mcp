#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import fs from "node:fs/promises";
import path from "node:path";
import { lookup as mimeLookup } from "mime-types";
import { chromium } from "playwright";

const LMSTUDIO_BASE_URL =
  process.env.LMSTUDIO_BASE_URL ?? "http://127.0.0.1:1234/v1";

const LMSTUDIO_NATIVE_BASE_URL =
  process.env.LMSTUDIO_NATIVE_BASE_URL ??
  LMSTUDIO_BASE_URL.replace("/v1", "/api/v1");

const LMSTUDIO_MODEL =
  process.env.LMSTUDIO_MODEL ?? "qwen/qwen3-vl-8b";

const LMSTUDIO_CONTEXT_LENGTH = Number(
  process.env.LMSTUDIO_CONTEXT_LENGTH ?? 8192
);

const LMSTUDIO_MAX_OUTPUT_TOKENS = Number(
  process.env.LMSTUDIO_MAX_OUTPUT_TOKENS ?? 2200
);

const LMSTUDIO_IDLE_UNLOAD_SECONDS = Number(
  process.env.LMSTUDIO_IDLE_UNLOAD_SECONDS ?? 300
);

const EXPLICIT_LOAD_FALLBACK =
  (process.env.LMSTUDIO_EXPLICIT_LOAD_FALLBACK ?? "true").toLowerCase() === "true";

const MAX_IMAGE_BYTES = Number(process.env.MAX_IMAGE_BYTES ?? 25 * 1024 * 1024);

const DEFAULT_IMAGE_ANALYSIS_PROMPT =
  "Analyze this image in detail. If it is a UI screenshot, describe the layout, component hierarchy, visible text, colors, spacing, typography, UX details, and possible implementation details for React/Tailwind.";

const DEFAULT_WEBPAGE_ANALYSIS_PROMPT =
  "Analyze this webpage screenshot in detail. Describe layout, sections, components, colors, typography, spacing, visible text, UX issues, and implementation hints for React/Tailwind.";

let idleUnloadTimer = null;

const server = new McpServer({
  name: "lmstudio-vision",
  version: "1.0.0",
});

function normalizeMime(mime) {
  if (!mime) return null;

  const cleanMime = mime.split(";")[0].trim().toLowerCase();

  if (cleanMime === "image/jpg") {
    return "image/jpeg";
  }

  return cleanMime;
}

function validateImageMime(mime) {
  const cleanMime = normalizeMime(mime);

  const allowed = new Set([
    "image/png",
    "image/jpeg",
    "image/webp",
  ]);

  if (!cleanMime || !allowed.has(cleanMime)) {
    throw new Error(
      `Unsupported image type: ${mime ?? "unknown"}. Use PNG, JPEG, or WebP.`
    );
  }

  return cleanMime;
}

function validateHttpUrl(url) {
  let parsed;

  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Invalid URL: ${url}`);
  }

  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new Error("Only http:// and https:// URLs are supported.");
  }

  return parsed;
}

function bufferToDataUrl(buffer, mime) {
  if (buffer.length > MAX_IMAGE_BYTES) {
    throw new Error(
      `Image is too large: ${(buffer.length / 1024 / 1024).toFixed(2)} MB. Max allowed is ${(MAX_IMAGE_BYTES / 1024 / 1024).toFixed(0)} MB.`
    );
  }

  return `data:${mime};base64,${buffer.toString("base64")}`;
}

async function localFileToDataUrl(imagePath) {
  const absolutePath = path.resolve(imagePath);
  const buffer = await fs.readFile(absolutePath);

  const mimeFromFile = mimeLookup(absolutePath);
  const mime = validateImageMime(mimeFromFile || "image/png");

  return bufferToDataUrl(buffer, mime);
}

async function remoteImageToDataUrl(imageUrl) {
  const parsed = validateHttpUrl(imageUrl);

  const response = await fetch(parsed.toString(), {
    redirect: "follow",
    headers: {
      "User-Agent":
        "Mozilla/5.0 (compatible; lmstudio-vision-mcp/1.0; +https://local)",
      "Accept": "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
    },
  });

  if (!response.ok) {
    throw new Error(
      `Failed to download image URL: ${response.status} ${response.statusText}`
    );
  }

  const contentType = response.headers.get("content-type");
  const mimeFromHeader = normalizeMime(contentType);

  let mime;

  if (mimeFromHeader?.startsWith("image/")) {
    mime = validateImageMime(mimeFromHeader);
  } else {
    const mimeFromUrl = mimeLookup(parsed.pathname);
    mime = validateImageMime(mimeFromUrl);
  }

  const arrayBuffer = await response.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);

  return bufferToDataUrl(buffer, mime);
}

async function webpageToDataUrl({
  url,
  full_page = true,
  wait_ms = 1500,
  viewport_width = 1440,
  viewport_height = 1000,
}) {
  const parsed = validateHttpUrl(url);

  const browser = await chromium.launch({
    headless: true,
  });

  try {
    const page = await browser.newPage({
      viewport: {
        width: viewport_width,
        height: viewport_height,
      },
      deviceScaleFactor: 1,
    });

    await page.goto(parsed.toString(), {
      waitUntil: "domcontentloaded",
      timeout: 45000,
    });

    if (wait_ms > 0) {
      await page.waitForTimeout(wait_ms);
    }

    const screenshot = await page.screenshot({
      type: "png",
      fullPage: full_page,
    });

    return bufferToDataUrl(Buffer.from(screenshot), "image/png");
  } finally {
    await browser.close();
  }
}

async function getLmStudioModelsForErrorMessage() {
  try {
    const response = await fetch(`${LMSTUDIO_BASE_URL}/models`, {
      method: "GET",
      headers: {
        "Content-Type": "application/json",
      },
    });

    if (!response.ok) {
      return `Could not read model list from ${LMSTUDIO_BASE_URL}/models. Status: ${response.status}`;
    }

    const json = await response.json();

    const ids = json?.data
      ?.map((model) => model?.id)
      ?.filter(Boolean);

    if (!ids?.length) {
      return "No models returned from /v1/models.";
    }

    return ids.map((id) => `- ${id}`).join("\n");
  } catch (error) {
    return `Could not read model list: ${error.message}`;
  }
}

async function loadLmStudioModel() {
  const response = await fetch(`${LMSTUDIO_NATIVE_BASE_URL}/models/load`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: LMSTUDIO_MODEL,
      context_length: LMSTUDIO_CONTEXT_LENGTH,
      flash_attention: true,
      offload_kv_cache_to_gpu: true,
      echo_load_config: true,
    }),
  });

  if (!response.ok) {
    const errorText = await response.text();
    const availableModels = await getLmStudioModelsForErrorMessage();

    throw new Error(
      [
        "Could not explicitly load LM Studio model.",
        `Model: ${LMSTUDIO_MODEL}`,
        `Load endpoint: ${LMSTUDIO_NATIVE_BASE_URL}/models/load`,
        `Context length: ${LMSTUDIO_CONTEXT_LENGTH}`,
        `Status: ${response.status}`,
        `Error: ${errorText}`,
        "",
        "Available models from /v1/models:",
        availableModels,
        "",
        "Try:",
        "1. Set LMSTUDIO_CONTEXT_LENGTH=4096 if 8192 fails.",
        "2. Manually unload other models from LM Studio.",
        "3. Check LM Studio Developer logs for the low-level engine error.",
      ].join("\n")
    );
  }

  return await response.json();
}

async function unloadLmStudioModel() {
  const response = await fetch(`${LMSTUDIO_NATIVE_BASE_URL}/models/unload`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      instance_id: LMSTUDIO_MODEL,
    }),
  });

  if (!response.ok) {
    const errorText = await response.text();

    console.error(
      `[lmstudio-vision] Could not unload model ${LMSTUDIO_MODEL}: ${response.status} ${errorText}`
    );
  }
}

function scheduleIdleUnload() {
  if (!Number.isFinite(LMSTUDIO_IDLE_UNLOAD_SECONDS)) return;
  if (LMSTUDIO_IDLE_UNLOAD_SECONDS <= 0) return;

  if (idleUnloadTimer) {
    clearTimeout(idleUnloadTimer);
  }

  idleUnloadTimer = setTimeout(() => {
    unloadLmStudioModel().catch((error) => {
      console.error(
        `[lmstudio-vision] Idle unload failed for ${LMSTUDIO_MODEL}: ${error.message}`
      );
    });
  }, LMSTUDIO_IDLE_UNLOAD_SECONDS * 1000);

  if (typeof idleUnloadTimer.unref === "function") {
    idleUnloadTimer.unref();
  }
}

function shouldTryExplicitLoad({ status, errorText }) {
  const lowerError = errorText.toLowerCase();

  return (
    status === 400 ||
    status === 404 ||
    status === 409 ||
    status === 500 ||
    lowerError.includes("failed to load") ||
    lowerError.includes("not found") ||
    lowerError.includes("not loaded") ||
    lowerError.includes("load") ||
    lowerError.includes("model")
  );
}

function extractNativeChatText(json) {
  const output = json?.output;

  if (Array.isArray(output)) {
    const textParts = output
      .filter((item) => item?.type === "message" && typeof item?.content === "string")
      .map((item) => item.content);

    if (textParts.length) {
      return textParts.join("\n");
    }
  }

  if (typeof json?.content === "string") {
    return json.content;
  }

  if (typeof json?.output_text === "string") {
    return json.output_text;
  }

  return JSON.stringify(json, null, 2);
}

async function askLmStudioVisionNative({ dataUrl, question }) {
  const payload = {
    model: LMSTUDIO_MODEL,
    input: [
      {
        type: "text",
        content: question ?? DEFAULT_IMAGE_ANALYSIS_PROMPT,
      },
      {
        type: "image",
        data_url: dataUrl,
      },
    ],
    context_length: LMSTUDIO_CONTEXT_LENGTH,
    temperature: 0.2,
    max_output_tokens: LMSTUDIO_MAX_OUTPUT_TOKENS,
    store: false,
  };

  let response = await fetch(`${LMSTUDIO_NATIVE_BASE_URL}/chat`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const firstErrorText = await response.text();

    if (
      !EXPLICIT_LOAD_FALLBACK ||
      !shouldTryExplicitLoad({
        status: response.status,
        errorText: firstErrorText,
      })
    ) {
      const availableModels = await getLmStudioModelsForErrorMessage();

      throw new Error(
        [
          `LM Studio native chat API error ${response.status}:`,
          firstErrorText,
          "",
          `Requested model: ${LMSTUDIO_MODEL}`,
          `Context length: ${LMSTUDIO_CONTEXT_LENGTH}`,
          "",
          "Available models from /v1/models:",
          availableModels,
        ].join("\n")
      );
    }

    await loadLmStudioModel();

    response = await fetch(`${LMSTUDIO_NATIVE_BASE_URL}/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      const secondErrorText = await response.text();
      const availableModels = await getLmStudioModelsForErrorMessage();

      throw new Error(
        [
          `LM Studio native chat API error after explicit load ${response.status}:`,
          secondErrorText,
          "",
          `Requested model: ${LMSTUDIO_MODEL}`,
          `Context length: ${LMSTUDIO_CONTEXT_LENGTH}`,
          "",
          "Available models from /v1/models:",
          availableModels,
          "",
          "Check:",
          "1. Try LMSTUDIO_CONTEXT_LENGTH=4096.",
          "2. Try manually unloading other models in LM Studio.",
          "3. Check LM Studio Developer logs for the real low-level load error.",
          "4. Make sure this exact Qwen3-VL model variant supports API vision input in your LM Studio version/runtime.",
        ].join("\n")
      );
    }
  }

  const json = await response.json();

  scheduleIdleUnload();

  return extractNativeChatText(json);
}

server.tool(
  "analyze_image",
  "Analyze an image with the vision model served by LM Studio. Supports either a local image path or a direct remote image URL.",
  {
    image_path: z
      .string()
      .optional()
      .describe("Local path to a PNG, JPEG, or WebP image on this laptop."),
    image_url: z
      .string()
      .url()
      .optional()
      .describe("Direct URL to a PNG, JPEG, or WebP image."),
    question: z
      .string()
      .optional()
      .describe("Specific question to ask about the image."),
  },
  async ({ image_path, image_url, question }) => {
    try {
      if (!image_path && !image_url) {
        throw new Error("Provide either image_path or image_url.");
      }

      if (image_path && image_url) {
        throw new Error("Provide only one of image_path or image_url, not both.");
      }

      const dataUrl = image_path
        ? await localFileToDataUrl(image_path)
        : await remoteImageToDataUrl(image_url);

      const answer = await askLmStudioVisionNative({
        dataUrl,
        question,
      });

      return {
        content: [
          {
            type: "text",
            text: answer,
          },
        ],
      };
    } catch (error) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Vision analysis failed:\n${error.message}`,
          },
        ],
      };
    }
  }
);

server.tool(
  "analyze_webpage",
  "Open a webpage URL, take a screenshot with Playwright, and analyze it with the vision model served by LM Studio.",
  {
    url: z
      .string()
      .url()
      .describe("Webpage URL to open and screenshot."),
    question: z
      .string()
      .optional()
      .describe("Specific question to ask about the webpage screenshot."),
    full_page: z
      .boolean()
      .optional()
      .default(true)
      .describe("Whether to capture the full page screenshot."),
    wait_ms: z
      .number()
      .int()
      .min(0)
      .max(10000)
      .optional()
      .default(1500)
      .describe("Extra wait time after page load in milliseconds."),
    viewport_width: z
      .number()
      .int()
      .min(320)
      .max(3840)
      .optional()
      .default(1440)
      .describe("Browser viewport width."),
    viewport_height: z
      .number()
      .int()
      .min(320)
      .max(2160)
      .optional()
      .default(1000)
      .describe("Browser viewport height."),
  },
  async ({
    url,
    question,
    full_page = true,
    wait_ms = 1500,
    viewport_width = 1440,
    viewport_height = 1000,
  }) => {
    try {
      const dataUrl = await webpageToDataUrl({
        url,
        full_page,
        wait_ms,
        viewport_width,
        viewport_height,
      });

      const answer = await askLmStudioVisionNative({
        dataUrl,
        question: question ?? DEFAULT_WEBPAGE_ANALYSIS_PROMPT,
      });

      return {
        content: [
          {
            type: "text",
            text: answer,
          },
        ],
      };
    } catch (error) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Webpage analysis failed:\n${error.message}`,
          },
        ],
      };
    }
  }
);

server.tool(
  "list_lmstudio_models",
  "List models visible from LM Studio /v1/models. Useful for checking the exact model id.",
  {},
  async () => {
    try {
      const availableModels = await getLmStudioModelsForErrorMessage();

      return {
        content: [
          {
            type: "text",
            text: [
              `Configured LM Studio base URL: ${LMSTUDIO_BASE_URL}`,
              `Configured LM Studio native base URL: ${LMSTUDIO_NATIVE_BASE_URL}`,
              `Configured model: ${LMSTUDIO_MODEL}`,
              `Configured context length: ${LMSTUDIO_CONTEXT_LENGTH}`,
              `Configured max output tokens: ${LMSTUDIO_MAX_OUTPUT_TOKENS}`,
              `Configured idle unload seconds: ${LMSTUDIO_IDLE_UNLOAD_SECONDS}`,
              "",
              "Available models:",
              availableModels,
            ].join("\n"),
          },
        ],
      };
    } catch (error) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Could not list LM Studio models:\n${error.message}`,
          },
        ],
      };
    }
  }
);

server.tool(
  "load_lmstudio_model",
  "Explicitly load the configured LM Studio model with the configured context length.",
  {},
  async () => {
    try {
      const result = await loadLmStudioModel();

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    } catch (error) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Could not load LM Studio model:\n${error.message}`,
          },
        ],
      };
    }
  }
);

server.tool(
  "unload_lmstudio_model",
  "Unload the configured LM Studio model from memory.",
  {},
  async () => {
    try {
      await unloadLmStudioModel();

      return {
        content: [
          {
            type: "text",
            text: `Unload request sent for ${LMSTUDIO_MODEL}.`,
          },
        ],
      };
    } catch (error) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Could not unload LM Studio model:\n${error.message}`,
          },
        ],
      };
    }
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
