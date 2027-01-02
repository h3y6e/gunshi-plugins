import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import fc from "fast-check";
import type { ArgSchema } from "gunshi";
import { kebabnize } from "gunshi/utils";
import { afterAll, expect, test } from "vitest";

import { same, viaGunshi, viaUsage } from "./runner.ts";
import type { Case } from "./runner.ts";

const dir = mkdtempSync(join(tmpdir(), "gunshi-plugin-usage-differential-"));

afterAll(() => {
  rmSync(dir, { recursive: true });
});

const names = ["alpha", "beta", "dryRun", "outputURL"] as const;
const shorts: Record<string, string> = { alpha: "a", beta: "b", dryRun: "d", outputURL: "o" };
const variables: Record<string, string> = {
  alpha: "EX_ALPHA",
  beta: "EX_BETA",
  dryRun: "EX_DRY_RUN",
  outputURL: "EX_OUTPUT_URL",
};

const flag = (name: (typeof names)[number]) =>
  fc
    .record({
      type: fc.constantFrom("boolean", "string", "enum"),
      short: fc.constantFrom(undefined, shorts[name], "a"),
      required: fc.boolean(),
      default: fc.boolean(),
      multiple: fc.boolean(),
      negatable: fc.boolean(),
      env: fc.boolean(),
      conflicts: fc.option(fc.constantFrom(...names.filter((n) => n !== name)), { nil: undefined }),
    })
    .map((f): ArgSchema => {
      const common = {
        ...(f.short && { short: f.short }),
        ...(f.conflicts && { conflicts: f.conflicts }),
      };
      const read = <S extends ArgSchema>(schema: S): S =>
        f.env ? { ...schema, env: variables[name] ?? "" } : schema;
      if (f.type === "boolean") return read({ type: "boolean", negatable: f.negatable, ...common });
      const value =
        f.type === "enum"
          ? { type: "enum" as const, choices: ["a", "b"] }
          : { type: "string" as const };
      return read({
        ...value,
        ...common,
        ...(f.required ? { required: true } : f.default && { default: "a" }),
        ...(f.multiple && { multiple: true }),
      });
    });

const positional = fc.constantFrom<ArgSchema>(
  { type: "positional" },
  { type: "positional", required: false },
  { type: "positional", default: "z" },
  { type: "positional", multiple: true },
);

const args = fc
  .record({
    alpha: fc.option(flag("alpha"), { nil: undefined }),
    beta: fc.option(flag("beta"), { nil: undefined }),
    dryRun: fc.option(flag("dryRun"), { nil: undefined }),
    outputURL: fc.option(flag("outputURL"), { nil: undefined }),
    pos: fc.option(positional, { nil: undefined }),
  })
  .map((a) =>
    Object.fromEntries(
      Object.entries(a).filter((e): e is [string, ArgSchema] => e[1] !== undefined),
    ),
  );

const withSubCommands = <T>(subCommands: fc.Arbitrary<T>) =>
  fc
    .record({
      args,
      toKebab: fc.boolean(),
      subCommands: fc.option(subCommands, { nil: undefined }),
    })
    .map((d) => {
      if (d.subCommands === undefined) return d;
      const { pos: _, ...flags } = d.args;
      return { ...d, args: flags };
    });

const definition = withSubCommands(
  fc.record({
    sub: withSubCommands(fc.record({ inner: fc.record({ args, toKebab: fc.boolean() }) })),
  }),
);

const spellings = [...names, "dry-run"];

const token = fc.oneof(
  fc.constantFrom(...spellings).map((n) => [`--${n}`]),
  fc.tuple(fc.constantFrom(...spellings), fc.constantFrom("a", "x")).map(([n, v]) => [`--${n}`, v]),
  fc
    .tuple(fc.constantFrom(...spellings), fc.constantFrom("a", "x", "true"))
    .map(([n, v]) => [`--${n}=${v}`]),
  fc.constantFrom(...spellings).map((n) => [`--no-${n}`]),
  fc
    .tuple(fc.constantFrom(...Object.values(shorts)), fc.constantFrom("a", "x"))
    .map(([s, v]) => [`-${s}`, v]),
  fc.constantFrom(["-ab"], ["-ad"]),
  fc.constantFrom(["p"], ["q"], ["--", "p"], ["--zzz"]),
);

const environment = fc
  .record({
    EX_ALPHA: fc.option(fc.constantFrom("a", "x", "1", "0"), { nil: undefined }),
    EX_BETA: fc.option(fc.constantFrom("a", "x", "1", "0"), { nil: undefined }),
    EX_DRY_RUN: fc.option(fc.constantFrom("a", "x", "1", "0"), { nil: undefined }),
    EX_OUTPUT_URL: fc.option(fc.constantFrom("a", "x", "1", "0"), { nil: undefined }),
  })
  .map((e) =>
    Object.fromEntries(
      Object.entries(e).flatMap(([k, v]): [string, string][] => (v === undefined ? [] : [[k, v]])),
    ),
  );

const cases: fc.Arbitrary<Case> = fc.record({
  command: definition,
  argv: fc
    .tuple(fc.constantFrom([], ["sub"], ["sub", "inner"]), fc.array(token, { maxLength: 4 }))
    .map(([path, t]) => [...path, ...t.flat()]),
  env: environment,
});

test("when gunshi and usage explain read the same random definition, argv, and env, they select the same command and bind the same values, or fail with the same error", async () => {
  // Arrange
  const spec = join(dir, "case.usage.kdl");
  const property = fc.asyncProperty(cases, async (c) => {
    const sub = c.command.subCommands?.sub;
    const inner = sub?.subCommands?.inner;
    const valued = (s: string) =>
      [c.command, sub, inner]
        .flatMap((d) => Object.values(d?.args ?? {}))
        .some((arg) => arg.short === s && arg.type !== "boolean");
    const grouped = c.argv.some(
      (w) => /^-[a-z]{2,}$/.test(w) && w.slice(1, -1).split("").some(valued),
    );
    const at =
      c.argv[0] === "sub" && sub ? (c.argv[1] === "inner" && inner ? inner : sub) : c.command;
    const declared = new Set(["--help", "-h", "--version", "-v"]);
    for (const [key, arg] of Object.entries(at.args)) {
      const name = at.toKebab || arg.toKebab ? kebabnize(key) : key;
      declared.add(`--${name}`);
      if (arg.negatable) declared.add(`--no-${name}`);
      if (arg.short) declared.add(`-${arg.short}`);
    }
    const undeclared = (w: string) =>
      w.startsWith("--")
        ? !declared.has(w.split("=")[0] ?? w)
        : (w.slice(1).split("=")[0] ?? "").split("").some((s) => !declared.has(`-${s}`));
    const takesValue = (w: string) => {
      const last = /^-[a-z]+$/.test(w) ? `-${w.at(-1)}` : w;
      return Object.entries(at.args).some(
        ([key, arg]) =>
          arg.type !== "boolean" &&
          arg.type !== "positional" &&
          [`--${at.toKebab || arg.toKebab ? kebabnize(key) : key}`, `-${arg.short}`].includes(last),
      );
    };
    const valueThenUndeclared = c.argv.some(
      (w, i) => takesValue(w) && /^-./.test(c.argv[i + 1] ?? "") && undeclared(c.argv[i + 1] ?? ""),
    );
    const doubleDashEntry = c.command.subCommands !== undefined && c.argv[0] === "--";
    fc.pre(!grouped && !valueThenUndeclared && !doubleDashEntry);

    // Act
    const [byUsage, byGunshi] = [await viaUsage(c, spec), await viaGunshi(c)];

    // Assert
    expect({ c, byUsage, byGunshi, same: same(byUsage, byGunshi) }).toMatchObject({ same: true });
  });

  // Act
  const run = fc.assert(property, { numRuns: 300 });

  // Assert
  await expect(run).resolves.toBeUndefined();
});
