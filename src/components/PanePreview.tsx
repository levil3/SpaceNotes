import { memo, useEffect, useState } from "react";
import { EditorPane } from "./EditorPane";

interface PanePreviewProps {
  /** Vault-relative path; empty renders an empty pane. */
  path: string;
  title: string;
  /** Bumped after saves / vault refreshes so the preview rereads disk. */
  revision: number;
}

/**
 * Read-only view used for every pane except the focused one. Splitting reuses
 * the existing single-document editor state for the focused pane; the other
 * panes only need to display their note, so they load it themselves and stay
 * read-only (clicking one hands focus back to App, which makes it live again).
 */
export const PanePreview = memo(function PanePreview({
  path,
  title,
  revision,
}: PanePreviewProps) {
  const [content, setContent] = useState("");
  const [error, setError] = useState("");
  // Only mount the editor once its own file has loaded. The editor initialises
  // its buffer on mount, so mounting it earlier with "" would leave the body
  // empty even after the read resolved.
  const [loadedFor, setLoadedFor] = useState("");

  useEffect(() => {
    if (!path) {
      setContent("");
      setError("");
      setLoadedFor("");
      return undefined;
    }
    let cancelled = false;
    setError("");
    window.levilNotes
      .readNote(path)
      .then((document) => {
        if (!cancelled) {
          setContent(document.content);
          setLoadedFor(path);
        }
      })
      .catch((reason) => {
        if (!cancelled) {
          setError(String(reason instanceof Error ? reason.message : reason));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [path, revision]);

  if (!path) {
    return <div className="pane-preview-empty">空分栏</div>;
  }
  if (error) {
    return <div className="pane-preview-empty">无法显示笔记：{error}</div>;
  }
  if (loadedFor !== path) {
    return <div className="pane-preview-empty">加载中…</div>;
  }
  return (
    <EditorPane
      key={path}
      path={path}
      title={title}
      content={content}
      readOnly
      onChange={() => {}}
      onZoom={() => {}}
      findEnabled={false}
    />
  );
});
