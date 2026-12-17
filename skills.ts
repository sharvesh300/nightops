import type { SkillManifest } from "@future-agi/omega-core";

/**
 * The team declares no skills: discovery and planning are tool steps plus two agents' instructions
 * (agents/*.agent.json). The generated `approval-aware-execution` skill was removed with the external
 * actions it guarded; add reviewed skills here when a later phase needs them.
 */
export const scaffoldSkills: readonly SkillManifest[] = [];
