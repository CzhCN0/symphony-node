import { Liquid } from "liquidjs";
import type { Issue } from "./domain.js";

const defaultPromptTemplate = `
You are working on a Linear issue.

Identifier: {{ issue.identifier }}
Title: {{ issue.title }}

Body:
{% if issue.description %}
{{ issue.description }}
{% else %}
No description provided.
{% endif %}
`.trim();

export interface PromptBuildOptions {
  attempt?: number | null;
}

const liquid = new Liquid({
  strictVariables: true,
  strictFilters: true
});

export async function buildPrompt(
  promptTemplate: string,
  issue: Issue,
  opts: PromptBuildOptions = {}
): Promise<string> {
  const template = promptTemplate.trim() === "" ? defaultPromptTemplate : promptTemplate;

  return liquid.parseAndRender(template, {
    attempt: opts.attempt ?? null,
    issue: toLiquidValue(issue)
  });
}

function toLiquidValue(value: unknown): unknown {
  if (value instanceof Date) {
    return value.toISOString();
  }

  if (Array.isArray(value)) {
    return value.map(toLiquidValue);
  }

  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, nested]) => [key, toLiquidValue(nested)])
    );
  }

  return value;
}
