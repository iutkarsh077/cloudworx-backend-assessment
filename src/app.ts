import express, { type ErrorRequestHandler, type Express } from 'express';
import { z } from 'zod';
import type { Config } from './config.js';
import { requireAuth, principalOf, type TokenVerifier } from './auth/verifyToken.js';
import { ProjectStore } from './domain/projectStore.js';
import { CatalogueClient } from './integrations/catalogueClient.js';
import { cataloguePanel, leadTimePanel, pricePanel, sizingPanel } from './integrations/panels.js';
import { PricingClient } from './integrations/pricingClient.js';
import { PanelRegistry } from './integrations/registry.js';
import { SizingClient } from './integrations/sizingClient.js';
import { EventBus } from './lib/eventBus.js';
import { AppError } from './lib/errors.js';
import { logger } from './lib/logger.js';
import { AssistantTools } from './mcp/tools.js';
import { BomService } from './services/bomService.js';
import { ResizeService, resizeRequestSchema } from './services/resizeService.js';
import { SidebarService } from './services/sidebarService.js';

export interface Services {
  projects: ProjectStore;
  catalogue: CatalogueClient;
  sizing: SizingClient;
  pricing: PricingClient;
  events: EventBus;
  panels: PanelRegistry;
  sidebar: SidebarService;
  bom: BomService;
  resize: ResizeService;
  assistant: AssistantTools;
}

/** Wire everything together. Tests call this with their own config and verifier. */
export function buildServices(config: Config, projects = new ProjectStore()): Services {
  const events = new EventBus();
  const catalogue = new CatalogueClient(config.catalogue);
  const sizing = new SizingClient(config.sizing);
  const pricing = new PricingClient(config.pricing);

  // The adapter registry: one line per panel. A new tool is a new file + one line here.
  const panels = new PanelRegistry()
    .register(cataloguePanel(catalogue))
    .register(sizingPanel(sizing, events))
    .register(pricePanel(pricing))
    .register(leadTimePanel(pricing));

  const sidebar = new SidebarService(projects, panels, config.sidebarBudgetMs);
  const bom = new BomService(projects, catalogue, pricing);
  const resize = new ResizeService(projects, sizing, catalogue, pricing, events, config.resizeTimeoutMs);
  const assistant = new AssistantTools({ sidebar, bom, resize, projects });
  return { projects, catalogue, sizing, pricing, events, panels, sidebar, bom, resize, assistant };
}

export function createApp(services: Services, verifier: TokenVerifier): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '64kb' }));

  app.get('/healthz', (_req, res) => {
    res.json({ status: 'ok' });
  });
  // Readiness also reports dependency state, which is what an on-call engineer wants first.
  app.get('/readyz', (_req, res) => {
    res.json({ status: 'ok', dependencies: { sizing: { circuit: services.sizing.breaker.getState() } } });
  });

  const api = express.Router();
  api.use(requireAuth(verifier));

  api.get('/projects/:projectId/items/:itemId/sidebar', async (req, res) => {
    const sidebar = await services.sidebar.forItem(principalOf(req), req.params.projectId!, req.params.itemId!);
    res.setHeader('cache-control', 'no-store');
    res.json(sidebar);
  });

  api.post('/projects/:projectId/items/:itemId/resize', async (req, res) => {
    const body = resizeRequestSchema.parse(req.body);
    res.json(await services.resize.resize(principalOf(req), req.params.projectId!, req.params.itemId!, body));
  });

  api.get('/projects/:projectId/bom', async (req, res) => {
    res.setHeader('cache-control', 'no-store');
    res.json(await services.bom.forProject(principalOf(req), req.params.projectId!));
  });

  // Server-sent events: slow sizing results and item changes reach open panels without polling.
  api.get('/projects/:projectId/events', (req, res) => {
    const projectId = req.params.projectId!;
    if (!services.projects.getProject(projectId)) throw new AppError(404, 'project_not_found', `No project ${projectId}`);
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write(': connected\n\n');
    const unsubscribe = services.events.subscribe(projectId, (event) => {
      res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    });
    const heartbeat = setInterval(() => res.write(': ping\n\n'), 15_000);
    req.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  });

  // Assistant tool endpoints, used by the agent runtime (and by the MCP stdio bridge).
  api.get('/assistant/tools', (_req, res) => {
    res.json({ tools: services.assistant.definitions() });
  });
  api.post('/assistant/tools/:name', async (req, res) => {
    res.json(await services.assistant.call(principalOf(req), req.params.name!, req.body));
  });
  api.post('/assistant/confirmations/:id', async (req, res) => {
    const { decision } = z.object({ decision: z.enum(['approve', 'reject']) }).parse(req.body);
    const confirmation = services.assistant.approve(principalOf(req), req.params.id!, decision);
    res.json({ confirmationId: confirmation.id, status: confirmation.status, summary: confirmation.summary });
  });
  api.get('/assistant/audit', (req, res) => {
    if (principalOf(req).role !== 'administrator') throw new AppError(403, 'not_permitted', 'Administrators only');
    res.json({ entries: services.assistant.audit.slice(-200) });
  });

  app.use('/api/v1', api);

  app.use((_req, _res, next) => next(new AppError(404, 'not_found', 'No such route')));
  const onError: ErrorRequestHandler = (error, _req, res, _next) => {
    if (error instanceof z.ZodError) {
      res.status(400).json({ error: { code: 'invalid_request', message: 'Request body is invalid', details: z.treeifyError(error) } });
      return;
    }
    if (error instanceof AppError) {
      res.status(error.status).json({ error: { code: error.code, message: error.message, details: error.details } });
      return;
    }
    if (error?.type === 'entity.parse.failed') {
      res.status(400).json({ error: { code: 'invalid_json', message: 'Body is not valid JSON' } });
      return;
    }
    logger.error('unhandled error', { error: (error as Error)?.message, stack: (error as Error)?.stack });
    res.status(500).json({ error: { code: 'internal_error', message: 'Something went wrong' } });
  };
  app.use(onError);
  return app;
}

