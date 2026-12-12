import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { applyASTTransform, canHandleWithAST, fillArgPlaceholders, type ASTTransform } from "./codemod.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "upshift-codemod-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function write(name: string, content: string): void {
  writeFileSync(path.join(dir, name), content, "utf8");
}
function read(name: string): string {
  return readFileSync(path.join(dir, name), "utf8");
}

describe("canHandleWithAST", () => {
  it("requires the fields each transform type needs", () => {
    expect(canHandleWithAST({ type: "rename-import-source", description: "", fromModule: "a" })).toBe(false);
    expect(canHandleWithAST({ type: "rename-import-source", description: "", fromModule: "a", toModule: "b" })).toBe(
      true
    );
    expect(canHandleWithAST({ type: "add-named-import", description: "", importModule: "m" })).toBe(false);
    expect(canHandleWithAST({ type: "rename-named-import", description: "", importModule: "m", importName: "x" })).toBe(
      false
    );
    expect(canHandleWithAST({ type: "replace-member-call", description: "", objectName: "o", propertyName: "p" })).toBe(
      false
    );
  });

  it("rejects unknown transform types", () => {
    expect(canHandleWithAST({ type: "nope" as ASTTransform["type"], description: "" })).toBe(false);
  });
});

describe("fillArgPlaceholders", () => {
  it("substitutes and reorders arguments", () => {
    expect(fillArgPlaceholders("f({arg1}, {arg0})", ["a", "b"])).toBe("f(b, a)");
  });

  it("blanks unfilled placeholders and does not confuse arg1 with arg10", () => {
    expect(fillArgPlaceholders("f({arg0}, {arg10})", ["a"])).toBe("f(a, )");
  });

  it("inserts `$` replacement patterns in argument text literally", () => {
    expect(fillArgPlaceholders("f({arg0})", ["'$&'"])).toBe("f('$&')");
    expect(fillArgPlaceholders("f({arg0})", ["`$'x$``"])).toBe("f(`$'x$``)");
    expect(fillArgPlaceholders("f({arg0})", ["price$1"])).toBe("f(price$1)");
  });
});

describe("applyASTTransform", () => {
  it("returns no results for non-JS files and skips unreadable ones", async () => {
    write("a.md", "# x");
    const t: ASTTransform = { type: "rename-import-source", description: "d", fromModule: "a", toModule: "b" };
    expect(await applyASTTransform(["a.md"], t, false, dir)).toEqual([]);
    expect(await applyASTTransform(["missing.ts"], t, false, dir)).toEqual([]);
  });

  it("rename-import-source rewrites the module specifier", async () => {
    write("a.ts", "import { x } from 'old-mod';\nimport y from 'other';\n");
    const res = await applyASTTransform(
      ["a.ts"],
      { type: "rename-import-source", description: "d", fromModule: "old-mod", toModule: "new-mod" },
      false,
      dir
    );
    expect(res[0].changed).toBe(true);
    expect(res[0].diff).toContain("new-mod");
    expect(read("a.ts")).toContain("from 'new-mod'");
    expect(read("a.ts")).toContain("from 'other'");
  });

  it("dryRun computes the diff without writing", async () => {
    const src = "import { x } from 'old-mod';\n";
    write("a.ts", src);
    const res = await applyASTTransform(
      ["a.ts"],
      { type: "rename-import-source", description: "d", fromModule: "old-mod", toModule: "new-mod" },
      true,
      dir
    );
    expect(res[0].changed).toBe(true);
    expect(read("a.ts")).toBe(src);
  });

  it("reports unchanged when nothing matches", async () => {
    write("a.ts", "const a = 1;\n");
    const res = await applyASTTransform(
      ["a.ts"],
      { type: "rename-member-access", description: "d", objectName: "X", propertyName: "y" },
      false,
      dir
    );
    expect(res).toEqual([{ file: path.join(dir, "a.ts"), changed: false, fixes: [] }]);
  });

  it("rename-member-access renames every occurrence, including non-call references", async () => {
    write("a.tsx", "ReactDOM.render(a);\nReactDOM.render(b);\nfoo(ReactDOM.render);\n");
    const res = await applyASTTransform(
      ["a.tsx"],
      {
        type: "rename-member-access",
        description: "d",
        objectName: "ReactDOM",
        propertyName: "render",
        newObjectName: "ReactDOMClient",
        newPropertyName: "createRoot",
      },
      false,
      dir
    );
    expect(res[0].fixes).toHaveLength(3);
    expect(read("a.tsx")).toBe(
      "ReactDOMClient.createRoot(a);\nReactDOMClient.createRoot(b);\nfoo(ReactDOMClient.createRoot);\n"
    );
  });

  it("replace-member-call keeps `$` patterns in arguments literal", async () => {
    write("b.ts", "obj.m('$&', \"$1\");\n");
    await applyASTTransform(
      ["b.ts"],
      {
        type: "replace-member-call",
        description: "d",
        objectName: "obj",
        propertyName: "m",
        newExpression: "n({arg1}, {arg0})",
      },
      false,
      dir
    );
    expect(read("b.ts")).toBe("n(\"$1\", '$&');\n");
  });

  it("replace-member-call transforms nested matching calls", async () => {
    write("c.ts", "obj.m(obj.m(1, 2), 3);\n");
    const res = await applyASTTransform(
      ["c.ts"],
      {
        type: "replace-member-call",
        description: "d",
        objectName: "obj",
        propertyName: "m",
        newExpression: "n({arg1}, {arg0})",
      },
      false,
      dir
    );
    expect(read("c.ts")).toBe("n(3, n(2, 1));\n");
    expect(res[0].fixes).toHaveLength(2);
  });

  it("replace-member-call injects addImport once, only when something changed", async () => {
    write("d.ts", "import x from 'y';\nReactDOM.render(<App />, root);\n".replace("<App />", "app"));
    const t: ASTTransform = {
      type: "replace-member-call",
      description: "d",
      objectName: "ReactDOM",
      propertyName: "render",
      newExpression: "createRoot({arg1}).render({arg0})",
      addImport: { name: "createRoot", from: "react-dom/client" },
    };
    await applyASTTransform(["d.ts"], t, false, dir);
    const out = read("d.ts");
    expect(out).toContain("createRoot(root).render(app)");
    expect(out.match(/react-dom\/client/g)).toHaveLength(1);

    write("e.ts", "const z = 1;\n");
    await applyASTTransform(["e.ts"], t, false, dir);
    expect(read("e.ts")).toBe("const z = 1;\n");
  });
});
