import Groq from "groq-sdk";
import systemInstruction from "../config/systemInstruction.js";

const PRIMARY_MODEL = "openai/gpt-oss-120b";
const FALLBACK_MODEL = "openai/gpt-oss-20b";

export const ai = new Groq({
  apiKey: process.env.GROQ_KEY,
});

const tools = [{
  type: 'function' as const,
  function: {
    name: 'git_push',
    description: 'Commit current workspace changes and push them to a GitHub branch. Use only when the user asks to push, commit, save to GitHub, or open a PR.',
    parameters: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'Short commit message summarizing the changes' },
        branch: { type: 'string', description: 'Branch name, kebab-case. Default: kanvas/<short-topic>' },
        openPr: { type: 'boolean', description: 'Also open a pull request' },
      },
      required: ['message'],
    },
  },
}];
/**
 * Extracts the first complete JSON object from a response.
 * Handles nested braces and braces inside strings safely.
 */
function extractBalancedJson(text: string) {
  const start = text.indexOf("{");
  if (start === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < text.length; i++) {
    const char = text[i];

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }

    if (char === '"') {
      inString = true;
    } else if (char === "{") {
      depth++;
    } else if (char === "}") {
      depth--;

      if (depth === 0) {
        return text.slice(start, i + 1);
      }
    }
  }

  return null;
}
interface ChatMessage {
  isAi: boolean;
  msg: string;
}

interface genResultProps {
  prompt: string;
  projectName: string;
  contextFiles: any[];
  messages?: ChatMessage[];
  onChunk?: (token: string) => void;
}

/**
 * Summarizes chat history into a concise engineering context string.
 * Called only when messages.length > 4.
 */
async function summarizeChatHistory(messages: ChatMessage[], projectName: string): Promise<string> {
  const historyText = messages
    .map((m) => `${m.isAi ? "AI" : "User"}: ${m.msg}`)
    .join("\n");

  const summaryPrompt = `You are summarizing a software engineering chat history for a project called "${projectName}".

Produce a concise technical summary covering:
- What was built or scaffolded
- Key files created or modified (list them)
- Current state of the project
- Any bugs fixed or issues resolved
- Anything left unresolved or mentioned as a next step

Be brief, factual, and technical. No fluff.

Chat history: ${historyText}`;

  let summaryResponse;

  for (const model of [PRIMARY_MODEL, FALLBACK_MODEL]) {
    try {
      summaryResponse = await ai.chat.completions.create({
        model,
        messages: [
          { role: "user", content: summaryPrompt }
        ],
        // "stream": true,
      });
      break;
    } catch {
      continue;
    }
  }

  return summaryResponse?.choices[0]?.message?.content?.trim() || "";
}
export const generateResult = async ({ prompt, projectName, contextFiles = [], messages = [], onChunk }: genResultProps) => {
  // Build conversation context: summarize if > 4 messages, otherwise pass raw
  let conversationContext = "";
  if (messages.length > 4) {
    console.log(`[AI] ${messages.length} messages found — summarizing chat history...`);
    const summary = await summarizeChatHistory(messages, projectName);
    console.log("\n\n", summary, "````````````````````summary")
    if (summary) {
      conversationContext = `\nPrevious Conversation Summary:\n${summary}\n`;
    }
  } else if (messages.length > 0) {
    conversationContext = `\nPrevious Conversation:\n${messages.map((m) => `${m.isAi ? "AI" : "User"}: ${m.msg}`).join("\n")}\n`;
  }

  const workspaceContext = `
Current Project:
${projectName}
${conversationContext}
The following files were retrieved using semantic search because they are the most relevant to the user's request.

Treat these files as the primary source of truth.

If the answer exists in these files:
- Base your answer on them.
- Preserve the existing architecture.
- Modify only the necessary files.

Relevant Files:

${contextFiles
      .map(
        (file) => `
====================================
File: ${file.path}

${file.content}
`
      )
      .join("\n")}
`;

  let rawText = "";
  let finishReason: string | null | undefined = null;
  const toolCallsMap = new Map<number, { id?: string; name: string; arguments: string }>();
  let hasResult = false;
  const needsGitTool = /\b(git|push|commit|pr|pull request|github|branch)\b/i.test(prompt);

  try {
    const models = [PRIMARY_MODEL, FALLBACK_MODEL];

    for (const model of models) {
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          rawText = "";
          finishReason = null;
          toolCallsMap.clear();

          const stream = await ai.chat.completions.create({
            model,
            stream: true,
            ...(needsGitTool ? { tools } : {}),
            max_completion_tokens: 8192,
            reasoning_effort: "low",
            messages: [{
              role: "system",
              content: `${systemInstruction}`
            }, {
              role: "user",
              content: `${workspaceContext} User: ${prompt}`
            }]
          });

          for await (const chunk of stream) {
            const choice = chunk.choices[0];
            if (!choice) continue;

            if (choice.finish_reason) {
              finishReason = choice.finish_reason;
            }

            const deltaContent = choice.delta?.content;
            if (deltaContent) {
              rawText += deltaContent;
              onChunk?.(deltaContent);
            }

            if (choice.delta?.tool_calls) {
              for (const tc of choice.delta.tool_calls) {
                const idx = tc.index ?? 0;
                const existing = toolCallsMap.get(idx) ?? { name: "", arguments: "" };
                if (tc.id) existing.id = tc.id;
                if (tc.function?.name) existing.name += tc.function.name;
                if (tc.function?.arguments) existing.arguments += tc.function.arguments;
                toolCallsMap.set(idx, existing);
              }
            }
          }

          hasResult = true;
          break;
        } catch (error: any) {
          // Recover if Groq rejected a "json" tool call that actually contains valid workspace JSON
          const apiErr = error?.error?.error;
          if (apiErr?.code === "tool_use_failed" && typeof apiErr?.failed_generation === "string") {
            try {
              const failed = JSON.parse(apiErr.failed_generation);
              if (failed?.name === "json" && failed?.arguments) {
                const parsedArgs = typeof failed.arguments === "string"
                  ? JSON.parse(failed.arguments)
                  : failed.arguments;
                if (parsedArgs && typeof parsedArgs === "object") {
                  return parsedArgs;
                }
              }
            } catch {
              // Fall through to normal retry/fallback
            }
          }

          console.log(error, "error")
          const retryable =
            error.status === 429 ||
            error.status === 500 ||
            error.status === 503;

          if (retryable && attempt < 3) {
            await new Promise((resolve) =>
              setTimeout(resolve, 1000 * Math.pow(2, attempt - 1))
            );
            continue;
          }

          if (model === PRIMARY_MODEL) {
            console.warn(
              `Primary model(${PRIMARY_MODEL}) failed.Trying ${FALLBACK_MODEL}...`
            );
            break;
          }

          throw error;
        }
      }

      if (hasResult) break;
    }
  } catch (error: any) {
    console.error("Gemini API Error:", error);

    if (error.status === 429) {
      return {
        text: `⚠️ Kanvas has temporarily reached its AI usage limit.

Please try again later or use another Gemini API key.`,
        fileTree: {},
        buildCommand: null,
        startCommand: null,
      };
    }

    return {
      text: `⚠️ Kanvas couldn't connect to the AI service.

Please try again in a few moments.`,
      fileTree: {},
      buildCommand: null,
      startCommand: null,
    };
  }

  if (!hasResult) {
    return {
      text: `⚠️ Kanvas couldn't generate a response.

Please try again in a few moments.`,
      fileTree: {},
      buildCommand: null,
      startCommand: null,
    };
  }

  const toolCalls = Array.from(toolCallsMap.values());
  console.log("------------" + JSON.stringify({ content: rawText, tool_calls: toolCalls }))
  console.log("------------" + JSON.stringify(toolCalls))

  const pushCall = toolCalls.find((c) => c.name === "git_push");
  if (pushCall) {
    let args: any = {};
    try { args = JSON.parse(pushCall.arguments || "{}"); } catch { }
    return {
      text: "",
      fileTree: {},
      buildCommand: null,
      startCommand: null,
      gitPush: { message: args.message, branch: args.branch, openPr: args.openPr },
    };
  }
  rawText = rawText.trim();

  // Conversation Mode: only treat as Workspace JSON if it starts with '{' or '```json'
  if (!rawText.startsWith("{") && !/^```json\b/i.test(rawText)) {
    return {
      text: rawText,
      fileTree: {},
      buildCommand: null,
      startCommand: null,
    };
  }

  // Strip only outer markdown code fences so code blocks inside "text" stay intact
  const cleaned = rawText
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  const jsonString = extractBalancedJson(cleaned);

  if (!jsonString) {
    console.error(
      "AI Response Parse Error: No balanced JSON found. Finish reason:",
      finishReason,
      "Raw preview:",
      rawText.slice(0, 300)
    );


    return {
      text:
        finishReason === 'length'
          ? "The requested change is too large to generate in a single response. Try breaking it into smaller steps."
          : "I generated a response, but it wasn't in a format I could apply to your project. Please try again.",
      fileTree: {},
      buildCommand: null,
      startCommand: null,
    };
  }

  try {
    return JSON.parse(jsonString);
  } catch (error) {
    console.error("AI Response Parse Error:", error);

    return {
      text:
        "I generated a response, but it contained malformed JSON. Please try again.",
      fileTree: {},
      buildCommand: null,
      startCommand: null,
    };
  }
};