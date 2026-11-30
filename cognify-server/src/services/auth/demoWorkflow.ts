/**
 * Workflow given to every guest account. Uses only AI steps so it runs end to
 * end with the offline mock provider and no third-party credentials.
 */
export const DEMO_WORKFLOW = {
  name: "Support Ticket Triage (demo)",
  description: "Classifies an inbound ticket, then drafts a reply. Runs on the mock LLM in the guest demo.",
  isActive: true,
  definition: {
    nodes: [
      {
        id: "demo-1",
        type: "triggerNode",
        name: "Inbound Ticket",
        position: { x: 80, y: 120 },
        data: { label: "Manual Trigger", triggerType: "MANUAL" },
        config: { triggerType: "MANUAL" },
      },
      {
        id: "demo-2",
        type: "aiNode",
        name: "Classify Ticket",
        position: { x: 340, y: 120 },
        data: { label: "Classify Ticket", agentType: "business" },
        config: {
          agentType: "business",
          prompt: "Classify this support ticket by intent (billing, bug, feature_request) and urgency. Ticket:\n{{input}}",
        },
      },
      {
        id: "demo-3",
        type: "aiNode",
        name: "Draft Reply",
        position: { x: 600, y: 120 },
        data: { label: "Draft Reply", agentType: "general" },
        config: {
          agentType: "general",
          prompt: "Draft a short, polite reply to the customer based on this classification:\n{{input}}",
        },
      },
    ],
    edges: [
      { id: "e-demo-1", source: "demo-1", target: "demo-2", type: "smoothstep" },
      { id: "e-demo-2", source: "demo-2", target: "demo-3", type: "smoothstep" },
    ],
  },
};
