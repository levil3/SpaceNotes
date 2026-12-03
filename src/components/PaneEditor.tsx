import { memo, useEffect, useRef, useState, type Ref } from "react";
import { EditorPane, type EditorHandle } from "./EditorPane";

interface PaneEditorProps {
  /** Vault-relative path; empty renders an empty pane. */
  path: string;
  title: string;
  isFocused: boolean;
  /** Live content supplied by App while this pane is focused. */
  liveContent?: string;
  readOnly: boolean;
  findEnabled: boolean;
  /** Bumped after saves / vault refreshes so unfocused panes reread disk. */
  revision: number;
  /** Content already known from App's cache, so the pane paints immediately. */
  initialContent?: string;
  editorRef?: Ref<EditorHandle>;
  onChange(markdown: string): void;
  onZoom(step: -1 | 1): void;
  onError?(message: string): void;
  onLoaded?(path: string, content: string): void;
}

function sameProps(prev: PaneEditorProps, next: PaneEditorProps) {
  return (
    prev.path === next.path &&
    prev.title === next.title &&
    prev.isFocused === next.isFocused &&
    prev.liveContent === next.liveContent &&
    prev.readOnly === next.readOnly &&
    prev.findEnabled === next.findEnabled &&
    prev.revision === next.revision &&
    prev.initialContent === next.initialContent &&
    prev.editorRef === next.editorRef
  );
}

/**
 * One editor instance per split pane. The same component (and therefore the
 * same mounted Milkdown editor) stays in place when focus moves between panes,
 * so switching panes does not tear down and rebuild the editor — that remount
 * was the visible flicker. Only the focused pane is writable; the others are
 * read-only previews of the same instance.
 */
export const PaneEditor = memo(function PaneEditor(props: PaneEditorProps) {
  const {
    path,
    title,
    isFocused,
    liveContent,
    readOnly,
    findEnabled,
    revision,
    initialContent,
    editorRef,
    onChange,
    onZoom,
    onError,
  } = props;
  const onLoadedRef = useRef(props.onLoaded);
  onLoadedRef.current = props.onLoaded;

  const [content, setContent] = useState(initialContent ?? "");
  const [loadedFor, setLoadedFor] = useState(
    initialContent !== undefined ? path : "",
  );
  const [error, setError] = useState("");

  // While focused, App owns the text; mirror it locally so leaving focus keeps
  // the exact last rendered content instead of showing an empty body.
  useEffect(() => {
    if (isFocused && liveContent !== undefined) {
      setContent(liveContent);
      setLoadedFor(path);
      setError("");
    }
  }, [isFocused, liveContent, path]);

  // Unfocused panes reread their file after saves / vault refreshes.
  useEffect(() => {
    if (!path) {
      setContent("");
      setLoadedFor("");
      setError("");
      return undefined;
    }
    if (isFocused && liveContent !== undefined) {
      return undefined;
    }
    let cancelled = false;
    setError("");
    window.levilNotes
      .readNote(path)
      .then((document) => {
        if (cancelled) {
          return;
        }
        setContent(document.content);
        setLoadedFor(path);
        onLoadedRef.current?.(path, document.content);
      })
      .catch((reason) => {
        if (!cancelled) {
          setError(String(reason instanceof Error ? reason.message : reason));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [path, revision, isFocused, liveContent]);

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
      ref={isFocused ? editorRef : undefined}
      path={path}
      title={title}
      content={isFocused && liveContent !== undefined ? liveContent : content}
      readOnly={readOnly}
      onChange={onChange}
      onZoom={onZoom}
      onError={onError}
      findEnabled={findEnabled}
    />
  );
}, sameProps);
