import type { PlacedItem, Project } from './types.js';

/**
 * Working copy of projects and their layouts.
 *
 * The host application is the source of truth for projects (see design doc §3). In production
 * this store is a MongoDB collection that caches the host's layout, writes changes back through
 * the host projects API, and is invalidated by the host's webhooks. Here it is in memory and
 * seeded with the project from the brief.
 */
export class ProjectStore {
  private readonly projects = new Map<string, Project>();
  private readonly locks = new Map<string, Promise<void>>();

  constructor(seed: Project[] = defaultProjects()) {
    for (const project of seed) this.projects.set(project.projectId, structuredClone(project));
  }

  getProject(projectId: string): Project | undefined {
    const project = this.projects.get(projectId);
    return project ? structuredClone(project) : undefined;
  }

  getItem(projectId: string, itemId: string): PlacedItem | undefined {
    return this.getProject(projectId)?.items.find((item) => item.itemId === itemId);
  }

  /**
   * Apply a change to one item if its revision still matches. Returns the updated item, or
   * undefined when the revision moved on (someone else changed it in the meantime).
   */
  updateItem(
    projectId: string,
    itemId: string,
    expectedRevision: number,
    change: (item: PlacedItem) => void,
  ): PlacedItem | undefined {
    const project = this.projects.get(projectId);
    const item = project?.items.find((candidate) => candidate.itemId === itemId);
    if (!item || item.revision !== expectedRevision) return undefined;
    change(item);
    item.revision += 1;
    return structuredClone(item);
  }

  /** Serialise work per item (e.g. two re-size clicks in a row) within this process. */
  async withItemLock<T>(projectId: string, itemId: string, fn: () => Promise<T>): Promise<T> {
    const key = `${projectId}/${itemId}`;
    const previous = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => (release = resolve));
    const chained = previous.then(() => current);
    this.locks.set(key, chained);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(key) === chained) this.locks.delete(key);
    }
  }
}

export function defaultProjects(): Project[] {
  const driveModel = (frame: string) => ({
    modelId: `cwx-d-${frame}`,
    lods: {
      high: `https://cdn.example.invalid/models/cwx-d-${frame}/lod0.glb`,
      medium: `https://cdn.example.invalid/models/cwx-d-${frame}/lod1.glb`,
      low: `https://cdn.example.invalid/models/cwx-d-${frame}/lod2.glb`,
    },
  });
  return [
    {
      projectId: 'P-24117',
      name: 'Water plant pump room',
      items: [
        {
          itemId: 'CAB-01',
          kind: 'cabinet',
          label: 'Cabinet 1',
          variantCode: 'CWX-CAB-800',
          modelRef: {
            modelId: 'cwx-cab-800',
            lods: {
              high: 'https://cdn.example.invalid/models/cwx-cab-800/lod0.glb',
              medium: 'https://cdn.example.invalid/models/cwx-cab-800/lod1.glb',
              low: 'https://cdn.example.invalid/models/cwx-cab-800/lod2.glb',
            },
          },
          position: { x: 0, y: 0, rotation: 0 },
          revision: 1,
        },
        {
          itemId: 'DRV-03',
          kind: 'drive',
          label: 'Pump drive M3',
          variantCode: 'CWX-D400-R7-090',
          modelRef: driveModel('r7'),
          sizingInput: { motorId: 'M3', powerKw: 75, voltageV: 400, duty: 'normal' },
          position: { x: 2, y: 0, rotation: 0 },
          revision: 1,
        },
        {
          itemId: 'DRV-04',
          kind: 'drive',
          label: 'Pump drive M4',
          variantCode: 'CWX-D400-R6-055',
          modelRef: driveModel('r6'),
          sizingInput: { motorId: 'M4', powerKw: 45, voltageV: 400, duty: 'normal' },
          position: { x: 3, y: 0, rotation: 0 },
          revision: 1,
        },
      ],
    },
  ];
}
