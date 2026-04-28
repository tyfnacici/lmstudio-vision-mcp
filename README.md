# LM Studio Vision MCP Bridge

Use your local vision models running in LM Studio from Claude Code through MCP.

This project lets you run a vision model locally on Claude Code. I use Tailscale to securely connect my devices, so my laptop can access the LM Studio server running on my desktop.

It supports:

- Local image analysis
- Remote image URL analysis
- Webpage screenshot analysis with Playwright
- LM Studio model loading with configurable context length
- Optional idle unload behavior

## Why?

Claude Code can be used with models that do not have native vision support (like GLM 5.1) with this MCP server, Claude Code can call a local vision model running in LM Studio and use the result as context.

## Requirements

* Node.js
* Claude Code
* LM Studio
* A vision-capable model in LM Studio
* Tailscale, optional but recommended for using another machine

## Installation

```bash
git clone https://github.com/tyfnacici/lmstudio-vision-mcp.git
cd lmstudio-vision-mcp

npm install
npx playwright install chromium
```

## LM Studio Setup

Start the LM Studio local server.

If LM Studio is running on the same machine:

```txt
http://127.0.0.1:1234
```

If LM Studio is running on another machine over Tailscale:

```txt
http://100.x.x.x:1234
```

Check available models:

```bash
curl http://100.x.x.x:1234/v1/models
```

Example model id:

```txt
qwen/qwen3-vl-8b
```

## Claude Code MCP Setup

For a remote LM Studio machine over Tailscale:

```bash
claude mcp add-json --scope user lmstudio-vision '{
  "type": "stdio",
  "command": "node",
  "args": ["/path/to/lmstudio-vision-mcp-bridge/index.js"],
  "env": {
    "LMSTUDIO_BASE_URL": "http://100.x.x.x:1234/v1",
    "LMSTUDIO_NATIVE_BASE_URL": "http://100.x.x.x:1234/api/v1",
    "LMSTUDIO_MODEL": "qwen/qwen3-vl-8b",
    "LMSTUDIO_CONTEXT_LENGTH": "32768",
    "LMSTUDIO_MAX_OUTPUT_TOKENS": "2200",
    "LMSTUDIO_IDLE_UNLOAD_SECONDS": "300",
    "LMSTUDIO_EXPLICIT_LOAD_FALLBACK": "true"
  }
}'
```

For LM Studio on the same machine:

```bash
claude mcp add-json --scope user lmstudio-vision '{
  "type": "stdio",
  "command": "node",
  "args": ["/path/to/lmstudio-vision-mcp-bridge/index.js"],
  "env": {
    "LMSTUDIO_BASE_URL": "http://127.0.0.1:1234/v1",
    "LMSTUDIO_NATIVE_BASE_URL": "http://127.0.0.1:1234/api/v1",
    "LMSTUDIO_MODEL": "qwen/qwen3-vl-8b",
    "LMSTUDIO_CONTEXT_LENGTH": "32768",
    "LMSTUDIO_MAX_OUTPUT_TOKENS": "2200",
    "LMSTUDIO_IDLE_UNLOAD_SECONDS": "300",
    "LMSTUDIO_EXPLICIT_LOAD_FALLBACK": "true"
  }
}'
```

Check MCP status:

```bash
claude mcp list
```

Inside Claude Code:

```txt
/mcp
```

## Usage

Analyze a local image:

```txt
Use lmstudio-vision analyze_image.

image_path: /Users/me/Desktop/screenshot.png

question:
Analyze this UI and explain the layout, components, colors, spacing, and React/Tailwind implementation details.
```

Analyze an image URL:

```txt
Use lmstudio-vision analyze_image.

image_url: https://example.com/image.png

question:
What is shown in this image?
```

Analyze a webpage:

```txt
Use lmstudio-vision analyze_webpage.

url: https://example.com

question:
Analyze this webpage UI and describe how to implement it.
```

## Useful Commands

List models visible to LM Studio:

```txt
Use lmstudio-vision list_lmstudio_models.
```

Explicitly load the configured model:

```txt
Use lmstudio-vision load_lmstudio_model.
```

Unload the configured model:

```txt
Use lmstudio-vision unload_lmstudio_model.
```

## Notes

The model id must exactly match the id returned by:

```bash
curl http://100.x.x.x:1234/v1/models
```

If you use Tailscale, expose LM Studio only inside your private tailnet. Do not expose the LM Studio server directly to the public internet.
