import assert from "node:assert/strict";
import test from "node:test";
import {
  buildOptions,
  displayOptionValue,
  displayPersonValue,
  loadDictionaryOptions,
  loadLookupUsers,
  optionValueAt,
  personValue,
  searchLookupUsers,
  toggleRawSelection,
} from "../src/lookups.ts";
import type { FieldUi, FormLookups, JsonSchema } from "../src/types.ts";

const typeSchema: JsonSchema = {
  type: "string",
  enum: ["travel", "meal"],
};

const typeUi: FieldUi = {
  widget: "select",
  label: "报销类型",
  dictCode: "expense_type",
};

test("dictionary lookups resolve labels while keeping the raw value", async () => {
  const lookups: FormLookups = {
    dictionary: async (code) => {
      assert.equal(code, "expense_type");
      return [
        { value: "travel", label: "差旅" },
        { value: "meal", label: "餐饮" },
      ];
    },
  };

  const items = await loadDictionaryOptions(lookups.dictionary, "expense_type");
  const options = buildOptions(typeSchema, typeUi, items);

  assert.equal(displayOptionValue(options, "travel"), "差旅");
  assert.equal(displayOptionValue(options, "meal"), "餐饮");
  assert.equal(optionValueAt(options, 0), "travel");
});

test("dictionary labels win over the enum without changing submitted values", async () => {
  const lookups: FormLookups = {
    dictionary: async () => [
      { value: 42, label: "高" },
      { value: 7, label: "低" },
    ],
  };
  const options = buildOptions(
    { type: "integer", enum: [42, 7] },
    { widget: "radio", dictCode: "priority" },
    await loadDictionaryOptions(lookups.dictionary, "priority"),
  );

  assert.equal(displayOptionValue(options, 42), "高");
  assert.equal(displayOptionValue(options, 7), "低");
  assert.equal(options[0]?.label, "高");
  assert.equal(options[1]?.label, "低");
  assert.equal(optionValueAt(options, 0), 42);
  assert.deepEqual(toggleRawSelection([7], 42, true), [7, 42]);
  assert.deepEqual(toggleRawSelection([7, 42], 42, false), [7]);
});

test("person lookups resolve names instead of showing ids", async () => {
  const names = await loadLookupUsers(
    async (ids) => {
      assert.deepEqual(ids, ["u-1002"]);
      return [{ id: "u-1002", name: "陈强" }];
    },
    ["u-1002"],
  );
  const resolved = new Map(Object.entries(names));

  assert.equal(
    displayPersonValue(["u-1002"], [], names, { loading: false, hasLookup: true }),
    "陈强",
  );
  assert.equal(resolved.get("u-1002"), "陈强");
  assert.equal(personValue(["u-1002"], false), "u-1002");
  assert.deepEqual(personValue(["u-1002"], true), ["u-1002"]);
});

test("search passes the selected org unit to the host", async () => {
  const items = await searchLookupUsers(
    async (query, orgUnitId) => {
      assert.equal(query, "陈");
      assert.equal(orgUnitId, "dept-1");
      return [{ id: "u-1002", name: "陈强" }];
    },
    "陈",
    "dept-1",
  );
  assert.deepEqual(items, [{ id: "u-1002", name: "陈强" }]);
});

test("without lookups the runtime keeps the old enum fallback", async () => {
  const items = await loadDictionaryOptions(undefined, "expense_type");
  const options = buildOptions(typeSchema, typeUi, items);
  assert.deepEqual(items, []);
  assert.equal(displayOptionValue(options, "travel"), "travel");
  assert.deepEqual(await loadLookupUsers(undefined, ["u-1002"]), {});
  assert.deepEqual(await searchLookupUsers(undefined, "陈"), []);
});

test("dictionary, user and search failures fall back to raw values", async () => {
  const broken: FormLookups = {
    dictionary: async () => {
      throw new Error("dictionary offline");
    },
    users: async () => {
      throw new Error("directory offline");
    },
    searchUsers: async () => {
      throw new Error("search offline");
    },
  };

  const items = await loadDictionaryOptions(broken.dictionary, "expense_type");
  const options = buildOptions(typeSchema, typeUi, items);
  assert.deepEqual(items, []);
  assert.equal(displayOptionValue(options, "travel"), "travel");

  const names = await loadLookupUsers(broken.users, ["u-1002"]);
  assert.deepEqual(names, {});
  assert.equal(
    displayPersonValue(["u-1002"], [], names, { loading: false, hasLookup: true }),
    "u-1002",
  );

  assert.deepEqual(await searchLookupUsers(broken.searchUsers, "陈"), []);
});

test("person names stay hidden behind a loading label until resolved", () => {
  assert.equal(
    displayPersonValue(["u-1002"], [], {}, { loading: true, hasLookup: true }),
    "加载中…",
  );
  assert.equal(
    displayPersonValue(["u-1002"], [], {}, { loading: false, hasLookup: false }),
    "u-1002",
  );
});
