import { describe, expect, it } from 'vitest';
import { getSnapshot } from 'mobx-state-tree';
import { createRootStore } from '@/stores/RootStore';
import { DEMO_PROJECT_TITLE, seedDemoProject } from '../demoProject';

describe('seedDemoProject', () => {
  it('names the demo after the product and answers the project it created', () => {
    const { projectStore } = createRootStore();
    const demo = seedDemoProject(projectStore);
    expect(demo.metadata.title).toBe(DEMO_PROJECT_TITLE);
    expect(DEMO_PROJECT_TITLE).toBe('Lumitra Sites demo');
    expect(projectStore.getProject(demo.id)).toBe(demo);
    expect(demo.findPageBySlug('')).toBeDefined();
  });

  it('shows no working title of the code base anywhere in its content', () => {
    const { projectStore } = createRootStore();
    const demo = seedDemoProject(projectStore);
    const text = JSON.stringify(getSnapshot(demo));
    expect(text).not.toMatch(/framer/i);
    expect(text).not.toContain('main content area');
    expect(text).toContain('Welcome to Lumitra Sites.');
  });
});
