import { describe, expect, it } from "vitest";
import {
  addColumnAfterFocused,
  addPaneInFocusedColumn,
  countPanes,
  ensurePane,
  findPane,
  remapPanePaths,
  removePane,
  removePanesWhere,
  setPanePath,
  type PaneColumn,
} from "./splitLayout";

function layout(): PaneColumn[] {
  return [
    {
      id: "col-1",
      panes: [
        { id: "pane-1", path: "a.md" },
        { id: "pane-2", path: "b.md" },
      ],
    },
    {
      id: "col-2",
      panes: [{ id: "pane-3", path: "c.md" }],
    },
  ];
}

describe("countPanes / findPane", () => {
  it("counts panes across columns", () => {
    expect(countPanes(layout())).toBe(3);
    expect(countPanes([])).toBe(0);
  });

  it("locates a pane with its column", () => {
    expect(findPane(layout(), "pane-3")).toMatchObject({
      columnIndex: 1,
      paneIndex: 0,
      pane: { path: "c.md" },
    });
    expect(findPane(layout(), "missing")).toBeNull();
  });
});

describe("setPanePath", () => {
  it("rewrites only the target pane", () => {
    const next = setPanePath(layout(), "pane-2", "z.md");
    expect(findPane(next, "pane-2")?.pane.path).toBe("z.md");
    expect(findPane(next, "pane-1")?.pane.path).toBe("a.md");
  });

  it("returns the same array when nothing changes", () => {
    const columns = layout();
    expect(setPanePath(columns, "pane-1", "a.md")).toBe(columns);
    expect(setPanePath(columns, "missing", "x.md")).toBe(columns);
  });
});

describe("splitting", () => {
  it("adds a column right after the focused pane's column", () => {
    const next = addColumnAfterFocused(layout(), "pane-1", {
      id: "col-3",
      panes: [{ id: "pane-4", path: "d.md" }],
    });
    expect(next.map((column) => column.id)).toEqual([
      "col-1",
      "col-3",
      "col-2",
    ]);
  });

  it("appends the column when the focused pane is unknown", () => {
    const next = addColumnAfterFocused(layout(), "gone", {
      id: "col-3",
      panes: [{ id: "pane-4", path: "d.md" }],
    });
    expect(next.map((column) => column.id)).toEqual([
      "col-1",
      "col-2",
      "col-3",
    ]);
  });

  it("inserts a row directly below the focused pane", () => {
    const next = addPaneInFocusedColumn(layout(), "pane-1", {
      id: "pane-4",
      path: "d.md",
    });
    expect(next[0].panes.map((pane) => pane.id)).toEqual([
      "pane-1",
      "pane-4",
      "pane-2",
    ]);
  });
});

describe("removePane", () => {
  it("focuses the pane that slid into place", () => {
    const { columns, nextPaneId } = removePane(layout(), "pane-1");
    expect(nextPaneId).toBe("pane-2");
    expect(findPane(columns, "pane-2")?.paneIndex).toBe(0);
  });

  it("focuses the previous pane when the last one is removed", () => {
    const { nextPaneId } = removePane(layout(), "pane-2");
    expect(nextPaneId).toBe("pane-1");
  });

  it("drops an emptied column and focuses into the neighbour", () => {
    const { columns, nextPaneId } = removePane(layout(), "pane-3");
    expect(columns.map((column) => column.id)).toEqual(["col-1"]);
    expect(nextPaneId).toBe("pane-2");
  });

  it("returns null focus for the only pane", () => {
    const single: PaneColumn[] = [
      { id: "col-1", panes: [{ id: "pane-1", path: "a.md" }] },
    ];
    const { columns, nextPaneId } = removePane(single, "pane-1");
    expect(columns).toEqual([]);
    expect(nextPaneId).toBeNull();
  });
});

describe("removePanesWhere / remapPanePaths", () => {
  it("removes panes and reports their ids", () => {
    const { columns, removedIds } = removePanesWhere(
      layout(),
      (pane) => pane.path === "b.md" || pane.path === "c.md",
    );
    expect(removedIds.sort()).toEqual(["pane-2", "pane-3"]);
    expect(columns.map((column) => column.id)).toEqual(["col-1"]);
    expect(countPanes(columns)).toBe(1);
  });

  it("remaps every pane path, keeping identity when unchanged", () => {
    const remapped = remapPanePaths(layout(), (path) =>
      path === "a.md" ? "renamed.md" : path,
    );
    expect(findPane(remapped, "pane-1")?.pane.path).toBe("renamed.md");
    const columns = layout();
    expect(remapPanePaths(columns, (path) => path)).toBe(columns);
  });
});

describe("ensurePane", () => {
  it("falls back to a single pane", () => {
    const fallback: PaneColumn = {
      id: "col-1",
      panes: [{ id: "pane-1", path: "" }],
    };
    expect(ensurePane([], fallback)).toEqual([fallback]);
    const columns = layout();
    expect(ensurePane(columns, fallback)).toBe(columns);
  });
});
