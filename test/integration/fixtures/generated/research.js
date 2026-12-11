"use strict";

const ResearchOutput = {
  type: "object",
  properties: {
    answer: { type: "string" },
    evidence: { type: "array", items: { type: "string" } }
  },
  required: ["answer", "evidence"],
  additionalProperties: false
};

const ReviewOutput = {
  type: "object",
  properties: {
    answer: { type: "string" },
    evidence: { type: "array", items: { type: "string" } },
    notes: { type: "array", items: { type: "string" } }
  },
  required: ["answer", "evidence", "notes"],
  additionalProperties: false
};

const group = phase("research");
const results = await pipeline(
  args.questions,
  async (question, original, index) => {
    const reader = await agent(`Research this question using available read-only source material: ${question}. Return a concise answer grounded in evidence, with references or specific supporting details in evidence.`, {
      label: `research-${index + 1}`,
      agentType: "reader",
      phase:group,
      schema: ResearchOutput,
      });

    return reader !== null
      ? { question, status: "ok", research: reader }
      : { question, status: "error", stage: "reader", error: "agent unavailable" };
  },
  async (item, question, index) => {
    if (item.status !== "ok") return item;

    const reviewer = await agent(`Crosscheck this research answer against the source material. Preserve supported claims, correct unsupported ones, and note any material uncertainty. Question: ${question}. Research: ${JSON.stringify(item.research)}`, {
      label: `review-research-${index + 1}`,
      agentType: "reviewer",
      phase:group,
      schema: ReviewOutput,
      });

    return reviewer !== null
      ? { question, status: "ok", reviewed: reviewer }
      : { question, status: "error", stage: "reviewer", error: "agent unavailable" };
  }
);

return { results };
