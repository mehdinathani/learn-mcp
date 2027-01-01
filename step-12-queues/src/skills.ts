import type { McpServer } from "@modelcontextprotocol/server";
import {
  SkillsExtension,
  skillEntry,
  type Skill,
  type SkillReadResult,
  type SkillSource,
} from "@modelcontextprotocol/server/ext/skills";
import monthlySalesReview from "../skills/monthly-sales-review/SKILL.md?raw";
import reportTemplate from "../skills/monthly-sales-review/references/report-template.md?raw";
import { DEFAULT_PLAYBOOK, getPlaybook, renderCompanyPlaybook } from "./playbook";
import { DEFAULT_SETTINGS, getSettings } from "./settings";
import type { Tenant } from "./tenant";

/**
 * Skills over MCP (step 10).
 *
 * The shared skill's files are bundled with the Worker and hashed once. The
 * company playbook is built per request from the resolved tenant's own settings;
 * the skill source closes over that tenant, so there is no company id in any
 * skill URI or input and no module-level tenant state.
 *
 * Every response carries `cacheScope: "private"` because the list includes the
 * signed-in company's playbook. Digests come from SKILL.md's bytes, so an admin
 * edit changes the manifest and the client asks for approval again.
 */

export const SKILL_URIS = {
  sharedSkill: "skill://monthly-sales-review/SKILL.md",
  sharedReportTemplate: "skill://monthly-sales-review/references/report-template.md",
  companyPlaybook: "skill://company-playbook/SKILL.md",
} as const;

type SharedSkill = {
  skill: Skill;
  texts: Record<string, string>;
};

let sharedSkillPromise: Promise<SharedSkill> | undefined;

/** Builds the static shared skill entry once per Worker isolate. */
function sharedSkill(): Promise<SharedSkill> {
  sharedSkillPromise ??= (async () => {
    const files: Record<string, string> = {
      "SKILL.md": monthlySalesReview,
      "references/report-template.md": reportTemplate,
    };
    const skill = await skillEntry("monthly-sales-review", files);
    return {
      skill,
      texts: {
        [SKILL_URIS.sharedSkill]: files["SKILL.md"]!,
        [SKILL_URIS.sharedReportTemplate]: files["references/report-template.md"]!,
      },
    };
  })();
  return sharedSkillPromise;
}

type CompanySkill = {
  skill: Skill;
  text: string;
};

/**
 * Builds this company's playbook skill from its own settings. If the database
 * or cache is temporarily unavailable, the shared skill must still be served,
 * so the company skill falls back to the default (empty) playbook with no
 * company data and logs only the failure type.
 */
async function companySkill(tenant: Tenant): Promise<CompanySkill> {
  try {
    const [playbook, { settings }] = await Promise.all([getPlaybook(tenant), getSettings(tenant)]);
    const text = renderCompanyPlaybook(playbook, settings);
    const skill = await skillEntry("company-playbook", { "SKILL.md": text });
    return { skill, text };
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    console.error(
      "company playbook skill failed:",
      typeof code === "string" ? code : (error as Error).name,
    );
    const text = renderCompanyPlaybook(DEFAULT_PLAYBOOK, DEFAULT_SETTINGS);
    const skill = await skillEntry("company-playbook", { "SKILL.md": text });
    return { skill, text };
  }
}

function createSkillSource(tenant: Tenant): SkillSource {
  return {
    async list() {
      const [shared, company] = await Promise.all([sharedSkill(), companySkill(tenant)]);
      return { skills: [shared.skill, company.skill] };
    },

    async get(uri) {
      const [shared, company] = await Promise.all([sharedSkill(), companySkill(tenant)]);
      if (uri === shared.skill.uri) return shared.skill;
      if (uri === company.skill.uri) return company.skill;
      return undefined;
    },

    async read(uri): Promise<SkillReadResult | undefined> {
      const shared = await sharedSkill();
      const sharedText = shared.texts[uri];
      if (sharedText !== undefined) return { text: sharedText, mimeType: "text/markdown" };

      if (uri === SKILL_URIS.companyPlaybook) {
        const company = await companySkill(tenant);
        return { text: company.text, mimeType: "text/markdown" };
      }

      return undefined;
    },
  };
}

export function attachSkills(server: McpServer, tenant: Tenant): void {
  const extension = new SkillsExtension({
    source: createSkillSource(tenant),
    cacheHint: { ttlMs: 60_000, cacheScope: "private" },
  });
  extension.attach(server);
}
