/**
 * Workflows given to every guest account. They need no third-party credentials
 * and run end to end on the offline mock LLM. Each starts from a built-in
 * sample payload, so pressing Run shows something without typing input.
 */
// Canvas nodes connect top to bottom, so depth runs down and branches sit side by side.
const at = (depth: number, side = 0) => ({ x: 320 + side * 180, y: 40 + depth * 140 });

const trigger = (id: string) => ({
  id,
  type: "triggerNode",
  name: "Start",
  position: at(0),
  data: { label: "Manual Trigger", triggerType: "MANUAL" },
  config: { triggerType: "MANUAL" },
});

function step(id: string, type: string, label: string, position: { x: number; y: number }, config: Record<string, any>) {
  return { id, type, name: label, position, data: { label, ...config }, config };
}

const edge = (source: string, target: string, branch?: "true" | "false") => ({
  id: `e-${source}-${target}`,
  source,
  target,
  type: "smoothstep",
  ...(branch ? { sourceHandle: branch } : {}),
});

const triage = {
  name: "1. Support ticket triage (demo)",
  description: "A condition node routes a sample ticket to a billing reply or a general reply. The other branch is skipped.",
  isActive: true,
  definition: {
    nodes: [
      trigger("t1"),
      step("t2", "transformNode", "Sample ticket", at(1), {
        mode: "template",
        template: "I was charged twice this month. Please refund one payment.",
      }),
      step("t3", "conditionNode", "Is it billing?", at(2), { operator: "contains", value: "charged" }),
      step("t4", "aiNode", "Billing reply", at(3, -1), {
        agentType: "business",
        prompt: "Draft a short reply from the billing team to this ticket:\n{{input}}",
      }),
      step("t5", "aiNode", "General reply", at(3, 1), {
        agentType: "general",
        prompt: "Draft a short, polite reply to this ticket:\n{{input}}",
      }),
    ],
    edges: [edge("t1", "t2"), edge("t2", "t3"), edge("t3", "t4", "true"), edge("t3", "t5", "false")],
  },
};

const approval = {
  name: "2. Refund with human approval (demo)",
  description: "The run pauses at the approval node until you approve or reject it from the run view.",
  isActive: true,
  definition: {
    nodes: [
      trigger("a1"),
      step("a2", "transformNode", "Sample refund request", at(1), {
        mode: "template",
        template: "Order 1042: customer asks for a 49 USD refund because the item arrived broken.",
      }),
      step("a3", "aiNode", "Summarize request", at(2), {
        agentType: "business",
        prompt: "Summarize this refund request for an approver:\n{{input}}",
      }),
      step("a4", "approvalNode", "Manager approval", at(3), {}),
      step("a5", "transformNode", "Record decision", at(4), { mode: "template", template: "Refund approved: {{input}}" }),
    ],
    edges: [edge("a1", "a2"), edge("a2", "a3"), edge("a3", "a4"), edge("a4", "a5")],
  },
};

const failingWebhook = {
  name: "3. Failing webhook: retries and replay (demo)",
  description:
    "The webhook URL is deliberately unreachable: the step is retried with backoff, then the run fails. Retry the run to see earlier steps reused from cache.",
  isActive: true,
  definition: {
    nodes: [
      trigger("w1"),
      step("w2", "aiNode", "Write notification", at(1), {
        agentType: "general",
        prompt: "Write a one-line notification that order 1042 has shipped.",
      }),
      step("w3", "httpNode", "Send webhook", at(2), {
        method: "POST",
        // Loopback: the SSRF guard refuses it, so every attempt fails at once, even offline.
        url: "http://127.0.0.1:9/webhook",
        body: '{"event":"order.shipped"}',
        retry: { maxAttempts: 3, backoffMs: 1000, backoff: "exponential" },
        timeoutMs: 5000,
      }),
    ],
    edges: [edge("w1", "w2"), edge("w2", "w3")],
  },
};

/** In display order: the first one is opened for a new guest. */
export const DEMO_WORKFLOWS = [triage, approval, failingWebhook];
