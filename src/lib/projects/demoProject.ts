// src/lib/projects/demoProject.ts
//
// The browser-only demo project behind "Try the editor" (`/?demo=1`, ./demoAddress.ts): its name and
// how it is seeded. It is what a visitor of the public Sites page meets first, so it carries the
// product's name, never a working title of the code base.

import type { ProjectModelType } from '@/models/ProjectModel';

/** The demo project's name, shown in the editor's top bar and the browser tab. */
export const DEMO_PROJECT_TITLE = 'Lumitra Sites demo';
const DEMO_PROJECT_DESCRIPTION = 'Try the editor without an account';

/** Seed a fresh demo project into the store and answer it. */
export function seedDemoProject(projectStore: { createProject(title: string, description?: string): ProjectModelType }): ProjectModelType {
  return projectStore.createProject(DEMO_PROJECT_TITLE, DEMO_PROJECT_DESCRIPTION);
}
