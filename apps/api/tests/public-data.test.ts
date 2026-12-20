/**
 * Public data grouping metadata: company authors, slug identities and
 * cross-provider aggregation keys used by the /data pages and API.
 */
import { describe, expect, test } from "bun:test";
import {
  cleanModelName,
  companyForModel,
  modelIdentity,
  modelKey,
  slugifyData,
} from "../src/services/model-authors.js";
import { buildGraph } from "../src/services/public-data-models.js";

describe("model author metadata", () => {
  test("maps model families to companies behind the model", () => {
    expect(companyForModel("deepseek-v4.1-flash")).toBe("DeepSeek");
    expect(companyForModel("glm-5.3")).toBe("GLM");
    expect(companyForModel("mimo-v2.6-flash")).toBe("Xiaomi");
    expect(companyForModel("subq-savant-1.4")).toBe("Subquadratic");
    expect(companyForModel("muse-ember-1.1")).toBe("Meta");
    expect(companyForModel("some-new-model")).toBe("Other");
  });

  test("builds clean display names and stable company/model keys", () => {
    expect(cleanModelName("DeepSeek V4.1 Flash 1214 Free")).toBe("DeepSeek V4.1 Flash 1214");
    expect(slugifyData("DeepSeek V4.1 Flash 1214")).toBe("deepseek-v4-1-flash-1214");
    const identity = modelIdentity("deepseek-v4.1-flash-free", "DeepSeek V4.1 Flash 1214 Free");
    expect(identity).toMatchObject({
      name: "DeepSeek V4.1 Flash 1214",
      company: "DeepSeek",
      companySlug: "deepseek",
    });
    expect(modelKey("deepseek-v4.1-flash-free", "DeepSeek V4.1 Flash 1214 Free")).toBe(
      modelKey("deepseek-v4.1-flash", "DeepSeek V4.1 Flash 1214"),
    );
  });

  test("keeps every company's daily tokens so market share sums to 100%", () => {
    const names = new Map([
      ["deepseek-v4.1-flash", "DeepSeek V4.1 Flash"],
      ["muse-ember-1.1", "Muse Ember"],
      ["glm-5.3", "GLM 5.3"],
    ]);
    const identity = (id: string) => modelIdentity(id, names.get(id));
    const keys = ["deepseek-v4.1-flash", "muse-ember-1.1", "glm-5.3"].map((id) =>
      modelKey(id, names.get(id)),
    );
    const identities = new Map(keys.map((key, index) => [key, identity(["deepseek-v4.1-flash", "muse-ember-1.1", "glm-5.3"][index])]));
    const totals = new Map([
      [keys[0], 500],
      [keys[1], 300],
      [keys[2], 200],
    ]);
    const graph = buildGraph(
      [
        { day: new Date("2026-12-19T00:00:00.000Z"), model: "deepseek-v4.1-flash", tokens: 500 },
        { day: new Date("2026-12-19T00:00:00.000Z"), model: "muse-ember-1.1", tokens: 300 },
        { day: new Date("2026-12-19T00:00:00.000Z"), model: "glm-5.3", tokens: 200 },
      ],
      identities,
      names,
      totals,
    );
    const day = graph.days[0];
    expect(day.totalTokens).toBe(1000);
    expect(day.companies).toEqual({ deepseek: 500, meta: 300, glm: 200 });
    expect(day.otherCompanies).toBe(0);
  });
});
