import { Router } from "express";
import { authMiddleware } from "../middleware/auth.middleware";
import { workspaceAccess } from "../middleware/workspaceAccess.middleware";
import { prisma } from "../config/db";
import { logger } from "../config/logger";
import { isValidModelSpec } from "../services/ai/providers/modelSpec";

async function computeDiff(oldText: string, newText: string): Promise<string> {
  const diff = await import("diff");
  const patches = diff.createPatch("prompt", oldText, newText);
  return patches;
}

export const DEFAULT_PROMPT_NAME = "Default prompt";

/**
 * Prompt the request refers to: ?promptId= / body.promptId when given (must be
 * in this workspace), otherwise the workspace's "Default prompt". Only saving
 * a version (create: true) creates the default prompt; reads never write.
 * Returns null when there is no such prompt.
 */
async function resolvePrompt(workspaceId: string, promptId?: string, opts: { create?: boolean } = {}) {
  if (promptId) {
    return prisma.prompt.findFirst({ where: { id: promptId, workspace_id: workspaceId } });
  }
  const where = { workspace_id_name: { workspace_id: workspaceId, name: DEFAULT_PROMPT_NAME } };
  if (!opts.create) return prisma.prompt.findUnique({ where });
  return prisma.prompt.upsert({
    where,
    create: { workspace_id: workspaceId, name: DEFAULT_PROMPT_NAME },
    update: {},
  });
}

const promptIdFrom = (req: any): string | undefined =>
  (typeof req.query.promptId === "string" && req.query.promptId) || req.body?.promptId || undefined;

const router = Router();

/** GET /api/prompts/:workspaceId/prompts — named prompts with their latest version number */
router.get("/:workspaceId/prompts", authMiddleware, workspaceAccess, async (req, res) => {
  try {
    const workspaceId = req.params.workspaceId as string;
    const prompts = await prisma.prompt.findMany({
      where: { workspace_id: workspaceId },
      orderBy: { created_at: "asc" },
      include: { versions: { orderBy: { version: "desc" }, take: 1, select: { version: true, model: true } } },
    });
    res.json(
      prompts.map(({ versions, ...p }) => ({ ...p, latestVersion: versions[0]?.version ?? null, model: versions[0]?.model ?? null }))
    );
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
});

/** POST /api/prompts/:workspaceId/prompts — create a named prompt. Body: { name, description? } */
router.post("/:workspaceId/prompts", authMiddleware, workspaceAccess, async (req, res) => {
  try {
    const workspaceId = req.params.workspaceId as string;
    const name = typeof req.body?.name === "string" ? req.body.name.trim().slice(0, 120) : "";
    if (!name) return res.status(400).json({ message: "name is required" });
    const prompt = await prisma.prompt.create({
      data: { workspace_id: workspaceId, name, description: req.body?.description ?? null },
    });
    res.status(201).json(prompt);
  } catch (err: any) {
    if (err.code === "P2002") return res.status(409).json({ message: "A prompt with this name already exists" });
    res.status(500).json({ message: err.message });
  }
});

/** GET /api/prompts/:workspaceId?promptId= — versions of one prompt (default: "Default prompt") */
router.get("/:workspaceId", authMiddleware, workspaceAccess, async (req, res) => {
  try {
    const workspaceId = req.params.workspaceId as string;
    const promptId = promptIdFrom(req);
    const prompt = await resolvePrompt(workspaceId, promptId);
    if (!prompt) {
      // No default prompt yet just means no versions; an unknown promptId is a 404.
      return promptId ? res.status(404).json({ message: "Prompt not found" }) : res.json([]);
    }

    const versions = await prisma.promptVersion.findMany({
      where:   { prompt_id: prompt.id },
      orderBy: { version: "desc" },
      select:  { id: true, version: true, title: true, content: true, model: true, temperature: true, prompt_id: true, created_at: true },
    });

    res.json(versions);
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
});

/** POST /api/prompts/:workspaceId — new version. Body: { title, content, model?, temperature?, promptId? } */
router.post("/:workspaceId", authMiddleware, workspaceAccess, async (req, res) => {
  try {
    const workspaceId = req.params.workspaceId as string;
    const userId      = (req as any).userId as string;
    const { title, content } = req.body;
    const model = req.body.model ?? "default";
    const temperature = req.body.temperature === undefined ? 0.2 : Number(req.body.temperature);

    if (!title || !content)
      return res.status(400).json({ message: "title and content are required" });
    if (!isValidModelSpec(model))
      return res.status(400).json({ message: 'model must be "default", "mock", "groq:<model>" or "mesh:<model>"' });
    if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2)
      return res.status(400).json({ message: "temperature must be between 0 and 2" });

    const prompt = await resolvePrompt(workspaceId, promptIdFrom(req), { create: true });
    if (!prompt) return res.status(404).json({ message: "Prompt not found" });

    const latest = await prisma.promptVersion.findFirst({
      where:   { prompt_id: prompt.id },
      orderBy: { version: "desc" },
    });

    const nextVersion = (latest?.version ?? 0) + 1;
    const diff = latest ? await computeDiff(latest.content, content) : undefined;

    const version = await prisma.promptVersion.create({
      data: {
        version: nextVersion,
        title,
        content,
        diff,
        model,
        temperature,
        prompt_id: prompt.id,
        workspace_id: workspaceId,
        user_id: userId,
      },
    });

    logger.info(`Prompt ${prompt.id} v${nextVersion} created in workspace ${workspaceId}`);
    res.status(201).json(version);
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
});

/** GET /api/prompts/:workspaceId/diff/:versionA/:versionB?promptId= */
router.get("/:workspaceId/diff/:versionA/:versionB", authMiddleware, workspaceAccess, async (req, res) => {
  try {
    const workspaceId = req.params.workspaceId as string;
    const versionA    = Number(req.params.versionA);
    const versionB    = Number(req.params.versionB);
    const prompt = await resolvePrompt(workspaceId, promptIdFrom(req));
    if (!prompt) return res.status(404).json({ message: "Prompt not found" });

    const [pvA, pvB] = await Promise.all([
      prisma.promptVersion.findUnique({ where: { prompt_id_version: { prompt_id: prompt.id, version: versionA } } }),
      prisma.promptVersion.findUnique({ where: { prompt_id_version: { prompt_id: prompt.id, version: versionB } } }),
    ]);

    if (!pvA || !pvB)
      return res.status(404).json({ message: "One or both versions not found" });

    const diff = await computeDiff(pvA.content, pvB.content);
    res.json({ from: versionA, to: versionB, diff });
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
});

/** POST /api/prompts/:workspaceId/rollback/:version?promptId= */
router.post("/:workspaceId/rollback/:version", authMiddleware, workspaceAccess, async (req, res) => {
  try {
    const workspaceId = req.params.workspaceId as string;
    const version     = Number(req.params.version);
    const userId      = (req as any).userId as string;
    const prompt = await resolvePrompt(workspaceId, promptIdFrom(req));
    if (!prompt) return res.status(404).json({ message: "Prompt not found" });

    const target = await prisma.promptVersion.findUnique({
      where: { prompt_id_version: { prompt_id: prompt.id, version } },
    });

    if (!target) return res.status(404).json({ message: "Version not found" });

    const latest = await prisma.promptVersion.findFirst({
      where:   { prompt_id: prompt.id },
      orderBy: { version: "desc" },
    });

    const nextVersion = (latest?.version ?? 0) + 1;
    const diff = latest ? await computeDiff(latest.content, target.content) : undefined;

    const rollback = await prisma.promptVersion.create({
      data: {
        version:      nextVersion,
        title:        `Rollback to v${version}: ${target.title}`,
        content:      target.content,
        diff,
        model:        target.model,
        temperature:  target.temperature,
        prompt_id:    prompt.id,
        workspace_id: workspaceId,
        user_id:      userId,
      },
    });

    logger.info(`Rolled back prompt ${prompt.id} to v${version} as new v${nextVersion}`);
    res.status(201).json(rollback);
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
});

export default router;
