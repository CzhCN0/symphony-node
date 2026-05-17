import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseDocument } from "yaml";
import { SymphonyError } from "./errors.js";
import type { WorkflowDefinition } from "./domain.js";

const workflowFileName = "WORKFLOW.md";

export function workflowFilePath(cwd = process.cwd()): string {
  return path.join(cwd, workflowFileName);
}

export async function loadWorkflow(filePath = workflowFilePath()): Promise<WorkflowDefinition> {
  let content: string;

  try {
    content = await readFile(filePath, "utf8");
  } catch (cause) {
    throw new SymphonyError("missing_workflow_file", `Missing WORKFLOW.md at ${filePath}`, {
      path: filePath,
      cause
    });
  }

  return parseWorkflow(content);
}

export function parseWorkflow(content: string): WorkflowDefinition {
  const { frontMatterLines, promptLines } = splitFrontMatter(content);
  const config = parseFrontMatter(frontMatterLines);
  const prompt = promptLines.join("\n").trim();

  return {
    config,
    prompt,
    promptTemplate: prompt
  };
}

function splitFrontMatter(content: string): {
  frontMatterLines: string[];
  promptLines: string[];
} {
  const lines = content.split(/\r\n|\n|\r/);

  if (lines[0] !== "---") {
    return { frontMatterLines: [], promptLines: lines };
  }

  const tail = lines.slice(1);
  const closingIndex = tail.findIndex((line) => line === "---");

  if (closingIndex === -1) {
    return { frontMatterLines: tail, promptLines: [] };
  }

  return {
    frontMatterLines: tail.slice(0, closingIndex),
    promptLines: tail.slice(closingIndex + 1)
  };
}

function parseFrontMatter(lines: string[]): Record<string, unknown> {
  const yaml = lines.join("\n");

  if (yaml.trim() === "") {
    return {};
  }

  let decoded: unknown;

  try {
    const document = parseDocument(yaml, { prettyErrors: false });

    if (document.errors.length > 0) {
      throw document.errors[0];
    }

    decoded = document.toJSON();
  } catch (cause) {
    throw new SymphonyError("workflow_parse_error", "Failed to parse WORKFLOW.md front matter", cause);
  }

  if (!isPlainObject(decoded)) {
    throw new SymphonyError(
      "workflow_front_matter_not_a_map",
      "WORKFLOW.md front matter must decode to a map"
    );
  }

  return decoded;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
