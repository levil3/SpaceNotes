/**
 * Pure layout model for split editor panes.
 *
 * The workspace keeps a two level grid so both split directions are useful:
 * columns lay panes out left-to-right (Cmd/Ctrl+D) and each column can stack
 * panes top-to-bottom (Cmd/Ctrl+Shift+D). Keeping the mutations here makes the
 * React code in App.tsx small and lets the tricky remove/remap cases be tested
 * without a DOM.
 */

export interface PaneSpec {
  id: string;
  /** Path relative to the open vault; "" means the pane shows no document. */
  path: string;
}

export interface PaneColumn {
  id: string;
  panes: PaneSpec[];
}

/** `row` splits left-to-right; `column` splits top-to-bottom. */
export type SplitDirection = "row" | "column";

export interface PaneLocation {
  columnIndex: number;
  paneIndex: number;
  column: PaneColumn;
  pane: PaneSpec;
}

export function countPanes(columns: PaneColumn[]): number {
  return columns.reduce((total, column) => total + column.panes.length, 0);
}

export function findPane(
  columns: PaneColumn[],
  paneId: string,
): PaneLocation | null {
  for (let columnIndex = 0; columnIndex < columns.length; columnIndex += 1) {
    const column = columns[columnIndex];
    const paneIndex = column.panes.findIndex((pane) => pane.id === paneId);
    if (paneIndex !== -1) {
      return {
        columnIndex,
        paneIndex,
        column,
        pane: column.panes[paneIndex],
      };
    }
  }
  return null;
}

/** Rewrites one pane's document, returning the same array when nothing changes. */
export function setPanePath(
  columns: PaneColumn[],
  paneId: string,
  path: string,
): PaneColumn[] {
  const location = findPane(columns, paneId);
  if (!location || location.pane.path === path) {
    return columns;
  }
  return columns.map((column, columnIndex) =>
    columnIndex !== location.columnIndex
      ? column
      : {
          ...column,
          panes: column.panes.map((pane, paneIndex) =>
            paneIndex === location.paneIndex ? { ...pane, path } : pane,
          ),
        },
  );
}

/** Adds a new full-height column immediately to the right of the focused pane. */
export function addColumnAfterFocused(
  columns: PaneColumn[],
  focusedPaneId: string,
  newColumn: PaneColumn,
): PaneColumn[] {
  const location = findPane(columns, focusedPaneId);
  const insertAt = location
    ? location.columnIndex + 1
    : columns.length;
  return [
    ...columns.slice(0, insertAt),
    newColumn,
    ...columns.slice(insertAt),
  ];
}

/** Adds a pane below the focused pane inside its own column. */
export function addPaneInFocusedColumn(
  columns: PaneColumn[],
  focusedPaneId: string,
  newPane: PaneSpec,
): PaneColumn[] {
  const location = findPane(columns, focusedPaneId);
  if (!location) {
    return [...columns, { id: `${newPane.id}-column`, panes: [newPane] }];
  }
  return columns.map((column, columnIndex) =>
    columnIndex !== location.columnIndex
      ? column
      : {
          ...column,
          panes: [
            ...column.panes.slice(0, location.paneIndex + 1),
            newPane,
            ...column.panes.slice(location.paneIndex + 1),
          ],
        },
  );
}

/**
 * Removes a pane and collapses its column when it was the last one. The
 * returned `nextPaneId` is the pane that should receive focus: the neighbour
 * that slid into its place, else the previous pane, else the first pane of the
 * adjacent column.
 */
export function removePane(
  columns: PaneColumn[],
  paneId: string,
): { columns: PaneColumn[]; nextPaneId: string | null } {
  const location = findPane(columns, paneId);
  if (!location) {
    return { columns, nextPaneId: null };
  }
  const remainingPanes = location.column.panes.filter(
    (pane) => pane.id !== paneId,
  );
  let nextColumns: PaneColumn[];
  if (remainingPanes.length === 0) {
    nextColumns = columns.filter(
      (_column, columnIndex) => columnIndex !== location.columnIndex,
    );
  } else {
    nextColumns = columns.map((column, columnIndex) =>
      columnIndex !== location.columnIndex
        ? column
        : { ...column, panes: remainingPanes },
    );
  }

  let nextPaneId: string | null = null;
  if (remainingPanes.length > 0) {
    nextPaneId =
      remainingPanes[
        Math.min(location.paneIndex, remainingPanes.length - 1)
      ].id;
  } else if (nextColumns.length > 0) {
    const neighbourColumn =
      nextColumns[Math.min(location.columnIndex, nextColumns.length - 1)];
    const lastPane =
      neighbourColumn.panes[neighbourColumn.panes.length - 1];
    nextPaneId = lastPane ? lastPane.id : null;
  }
  return { columns: nextColumns, nextPaneId };
}

/** Drops every pane whose document matches the predicate. */
export function removePanesWhere(
  columns: PaneColumn[],
  predicate: (pane: PaneSpec) => boolean,
): { columns: PaneColumn[]; removedIds: string[] } {
  const removedIds: string[] = [];
  const nextColumns = columns
    .map((column) => {
      const panes = column.panes.filter((pane) => {
        if (predicate(pane)) {
          removedIds.push(pane.id);
          return false;
        }
        return true;
      });
      return panes.length === column.panes.length
        ? column
        : { ...column, panes };
    })
    .filter((column) => column.panes.length > 0);
  return { columns: nextColumns, removedIds };
}

export function remapPanePaths(
  columns: PaneColumn[],
  map: (path: string) => string,
): PaneColumn[] {
  let changed = false;
  const nextColumns = columns.map((column) => ({
    ...column,
    panes: column.panes.map((pane) => {
      const nextPath = map(pane.path);
      if (nextPath === pane.path) {
        return pane;
      }
      changed = true;
      return { ...pane, path: nextPath };
    }),
  }));
  return changed ? nextColumns : columns;
}

/** Guarantees at least one pane so the editor area never renders empty. */
export function ensurePane(
  columns: PaneColumn[],
  fallback: PaneColumn,
): PaneColumn[] {
  return columns.length > 0 ? columns : [fallback];
}
