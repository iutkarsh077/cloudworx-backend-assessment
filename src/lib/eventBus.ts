import { EventEmitter } from 'node:events';

export type WorkspaceEvent =
  | {
      type: 'sizing.completed';
      projectId: string;
      itemId: string;
      inputKey: string;
      result: { recommendedVariant: string; frame: string; loadPercent: number; toolVersion: string };
    }
  | { type: 'sizing.failed'; projectId: string; itemId: string; inputKey: string; reason: string }
  | { type: 'item.updated'; projectId: string; itemId: string; revision: number; variantCode: string };

/**
 * In-process pub/sub that feeds the SSE stream. Events never carry prices, so they can be
 * broadcast to everyone viewing a project regardless of role.
 *
 * Production note: replicas would share events through Redis pub/sub (or Azure Web PubSub),
 * because the SSE connection and the sizing call can land on different replicas.
 */
export class EventBus {
  private readonly emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(0);
  }

  publish(event: WorkspaceEvent): void {
    this.emitter.emit(`project:${event.projectId}`, event);
  }

  subscribe(projectId: string, listener: (event: WorkspaceEvent) => void): () => void {
    const channel = `project:${projectId}`;
    this.emitter.on(channel, listener);
    return () => this.emitter.off(channel, listener);
  }
}
