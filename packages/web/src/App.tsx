import { Suspense, lazy, useCallback, useEffect, useReducer, useRef, useState } from "react";
import { rememberModel } from "./lib/modelChoice";
import {
  ApiError,
  createAttachment,
  createConversation,
  createProject,
  deleteConversation,
  deleteProject,
  getConversation,
  getMe,
  listConversations,
  listProjects,
  logout,
  renameConversation,
  sendMessage,
  setUnauthorizedHandler,
  updateConversation,
  updateProject,
  uploadFile,
} from "./lib/api";
import { chatReducer, initialChatState, type ChatMessage } from "./lib/chatReducer";
import { useIdleTimeout } from "./lib/idle";
import { conversationIdFromPath, currentRoute, navigate, usePath, useRoute } from "./lib/router";
import { attachmentType } from "./lib/files";
import type { AttachmentMeta, Conversation, Me, Project } from "./lib/types";
import { AdminPage } from "./components/AdminPage";
import { ImportPage } from "./components/ImportPage";
import { ChatPanel } from "./components/ChatPanel";
import { IdleWarning } from "./components/IdleWarning";
import { UpdateBanner } from "./components/UpdateBanner";
import { useVersionWatch } from "./lib/useVersionWatch";
import { LoginPage } from "./components/LoginPage";
import { ProjectPage } from "./components/ProjectPage";
import { Sidebar } from "./components/Sidebar";
import { Icon } from "./components/Icon";
import { DocumentViewer } from "./components/DocumentViewer";
import { DocumentViewerContext, type OpenDocument } from "./lib/documentViewer";
import { StartComposer } from "./components/StartComposer";
import { brand } from "./brand";
import { TrainingGate } from "./components/TrainingSections";

const TrainingCoursePage = lazy(() => import("./components/TrainingCoursePage").then((m) => ({ default: m.TrainingCoursePage })));

// The HIPAA documents ship in their own chunk: the chat bundle stays lean.
const DocumentationPage = lazy(() => import("./components/DocumentationPage").then((m) => ({ default: m.DocumentationPage })));

type Auth =
  | { status: "loading" }
  | { status: "anon"; reason: string | null }
  | { status: "error"; message: string }
  | { status: "authed"; me: Me };

let localSeq = 0;
const localId = (p: string) => `local-${p}-${++localSeq}`;


function Docs(props: { backLabel: string; backTo: "/login" | "/"; me?: Me }) {
  return (
    <Suspense
      fallback={
        <main className="center-screen" aria-busy="true">
          <p className="muted">Loading…</p>
        </main>
      }
    >
      <DocumentationPage {...props} />
    </Suspense>
  );
}

/** Message for the login page when the OIDC callback redirected here with `?error=`. */
function signInErrorReason(): string | null {
  const err = new URLSearchParams(window.location.search).get("error");
  if (!err) return null;
  if (err === "login") return "Sign-in could not be completed. Please try again.";
  return "The sign-in request was invalid or expired. Please try again.";
}

/** Tabs of this browser tell each other when someone signs in or out. */
const AUTH_CHANNEL = "hx-auth";
function announceAuthChange(): void {
  try {
    const c = new BroadcastChannel(AUTH_CHANNEL);
    c.postMessage("changed");
    c.close();
  } catch {
    /* no BroadcastChannel */
  }
}

export function App() {
  const route = useRoute();
  const path = usePath();
  const [auth, setAuth] = useState<Auth>({ status: "loading" });
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectView, setProjectView] = useState<string | null>(null);
  const [selected, setSelected] = useState<Conversation | null>(null);
  const [loadingConv, setLoadingConv] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  // Desktop: the sidebar's width is dragged, and it can be hidden; both remembered in this browser.
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    try { const v = Number(localStorage.getItem("hx.sidebar.width")); return v >= 220 && v <= 480 ? v : 272; } catch { return 272; }
  });
  const [sidebarHidden, setSidebarHidden] = useState<boolean>(() => {
    try { return localStorage.getItem("hx.sidebar.hidden") === "1"; } catch { return false; }
  });
  const setHidden = (v: boolean) => { setSidebarHidden(v); try { localStorage.setItem("hx.sidebar.hidden", v ? "1" : "0"); } catch { /* private window */ } };
  const startResize = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = sidebarWidth;
    let w = startW;
    const move = (ev: PointerEvent) => { w = Math.max(220, Math.min(480, startW + ev.clientX - startX)); setSidebarWidth(w); };
    const up = () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); try { localStorage.setItem("hx.sidebar.width", String(w)); } catch { /* private window */ } };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  const [listError, setListError] = useState<string | null>(null);
  // A document opened from a card: shown beside the chat (or over it, on a phone).
  const [viewerDoc, setViewerDoc] = useState<OpenDocument | null>(null);
  const [viewerWide, setViewerWide] = useState(false);
  // The start screen accepts dropped files anywhere, not only on the box.
  const homeRef = useRef<HTMLDivElement>(null);
  // A page left open after a deploy is told to reload.
  const newVersion = useVersionWatch(true);
  const [chat, dispatch] = useReducer(chatReducer, initialChatState);
  const chatRef = useRef(chat);
  chatRef.current = chat;
  const abortRef = useRef<AbortController | null>(null);
  const loadSeq = useRef(0);

  const abortStream = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  /** Limpia todo el estado en memoria y vuelve a /login. */
  const clearAll = useCallback(
    (reason: string | null) => {
      abortStream();
      setAuth({ status: "anon", reason });
      setConversations([]);
      setProjects([]);
      setProjectView(null);
      setSelected(null);
      setListError(null);
      dispatch({ type: "reset" });
      // The documentation is public: a visitor who lands there (or whose session expires while reading) stays.
      if (currentRoute() !== "/documentation") navigate("/login", { replace: true });
    },
    [abortStream],
  );

  // A 401 only means "expired" if this tab had a session; a first visit just lands on the login page.
  const hadSession = useRef(false);
  useEffect(() => {
    setUnauthorizedHandler(() => clearAll(hadSession.current ? "Your session has ended: it expired, or this account signed in somewhere else. Please sign in again." : signInErrorReason()));
    return () => setUnauthorizedHandler(null);
  }, [clearAll]);

  const refreshConversations = useCallback(async () => {
    try {
      setConversations(await listConversations());
      setListLoaded(true);
      setListError(null);
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 401)) setListError("Could not load the conversation list.");
    }
  }, []);

  const refreshProjects = useCallback(async () => {
    try {
      setProjects(await listProjects());
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 401)) setListError("Could not load the project list.");
    }
  }, []);

  const bootstrap = useCallback(async () => {
    setAuth({ status: "loading" });
    try {
      const me = await getMe();
      hadSession.current = true;
      setAuth({ status: "authed", me });
      await refreshConversations();
      await refreshProjects();
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) return; // ya gestionado por el handler
      setAuth({ status: "error", message: "Could not connect to the server. Please try again." });
    }
  }, [refreshConversations, refreshProjects]);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  // One session at a time. When this browser signs in or out in another tab, this tab follows at once;
  // when the account signs in somewhere else, this tab finds out as soon as the person comes back to it
  // (not on a timer, which would keep an idle session alive).
  const recheckSession = useCallback(async () => {
    const before = authRef.current;
    try {
      const me = await getMe();
      // Another account now owns this browser's session: start clean as that account.
      if (before.status !== "authed" || before.me.user.id !== me.user.id) window.location.reload();
    } catch {
      // A 401 is handled by the unauthorized handler, which shows the sign-in page.
    }
  }, []);
  useEffect(() => {
    let channel: BroadcastChannel | null = null;
    try {
      channel = new BroadcastChannel(AUTH_CHANNEL);
      channel.onmessage = () => void recheckSession();
    } catch {
      /* no BroadcastChannel: the checks below still apply */
    }
    let last = 0;
    const onBack = () => {
      if (document.visibilityState !== "visible" || authRef.current.status !== "authed" || Date.now() - last < 15_000) return;
      last = Date.now();
      void recheckSession();
    };
    document.addEventListener("visibilitychange", onBack);
    window.addEventListener("focus", onBack);
    return () => {
      channel?.close();
      document.removeEventListener("visibilitychange", onBack);
      window.removeEventListener("focus", onBack);
    };
  }, [recheckSession]);

  // Rutas según estado de autenticación.
  useEffect(() => {
    if (auth.status === "anon" && route !== "/login" && route !== "/documentation") navigate("/login", { replace: true });
    if (auth.status === "authed") {
      if (route === "/login") navigate("/", { replace: true });
      if (route === "/admin" && !auth.me.user.roles.includes("admin")) navigate("/", { replace: true });
    }
  }, [auth, route]);

  // Training gate: coming back from the training document, re-read the profile so the lock lifts.
  const refreshMe = useCallback(async () => {
    try {
      const me = await getMe();
      setAuth({ status: "authed", me });
    } catch {
      // A 401 is handled by the unauthorized handler; anything else keeps the current profile.
    }
  }, []);
  const authRef = useRef<Auth>(auth);
  authRef.current = auth;
  useEffect(() => {
    const a = authRef.current;
    if (route === "/" && a.status === "authed" && a.me.training?.required && !a.me.training.complete) void refreshMe();
  }, [route, refreshMe]);

  const doLogout = useCallback(
    async (reason: string | null) => {
      abortStream();
      let logoutUrl: string | null = null;
      try {
        logoutUrl = (await logout()).logoutUrl;
        announceAuthChange();
      } catch {
        // Aunque falle, limpiamos el estado local.
      }
      clearAll(reason);
      if (logoutUrl && /^https?:\/\//i.test(logoutUrl)) {
        // Cierre en el proveedor de identidad (Cognito); vuelve a /login al terminar.
        window.location.assign(logoutUrl);
      }
    },
    [abortStream, clearAll],
  );

  const idle = useIdleTimeout({
    enabled: auth.status === "authed",
    timeoutSeconds: auth.status === "authed" ? auth.me.session.idleTimeoutSeconds : 0,
    onExpire: () => void doLogout("You were signed out due to inactivity."),
  });

  const selectConversation = useCallback(
    async (id: string) => {
      abortStream();
      setProjectView(null);
      setSidebarOpen(false);
      navigate(`/c/${id}`);
      const seq = ++loadSeq.current;
      const known = conversations.find((c) => c.id === id) ?? null;
      setSelected(known);
      setLoadingConv(true);
      dispatch({ type: "reset" });
      try {
        const r = await getConversation(id);
        if (seq !== loadSeq.current) return;
        setSelected(r.conversation);
        dispatch({ type: "load", conversationId: id, messages: r.messages });
      } catch (e) {
        if (seq !== loadSeq.current) return;
        if (!(e instanceof ApiError && e.status === 401)) {
          dispatch({ type: "transport_error", message: "Could not load the conversation." });
        }
      } finally {
        if (seq === loadSeq.current) setLoadingConv(false);
      }
    },
    [abortStream, conversations],
  );

  // Deep link or reload on /c/<id>: open that conversation once the list is known; an unknown id goes home.
  const [listLoaded, setListLoaded] = useState(false);
  useEffect(() => {
    if (auth.status !== "authed" || !listLoaded) return;
    const id = conversationIdFromPath(path);
    if (!id) {
      if (route === "/" && path !== "/") navigate("/", { replace: true });
      return;
    }
    if (selected?.id === id || loadingConv) return;
    if (conversations.some((c) => c.id === id)) void selectConversation(id);
    else navigate("/", { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auth.status, listLoaded, path, route, conversations]);

  // Phone drawer: Escape closes it and focus moves inside when it opens.
  useEffect(() => {
    if (!sidebarOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSidebarOpen(false);
    };
    window.addEventListener("keydown", onKey);
    document.getElementById("sidebar")?.querySelector<HTMLElement>("button, a")?.focus();
    return () => window.removeEventListener("keydown", onKey);
  }, [sidebarOpen]);

  // The document preview closes with Escape, and whenever the conversation changes.
  useEffect(() => {
    if (!viewerDoc) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setViewerDoc(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [viewerDoc]);
  const selectedIdForViewer = selected?.id ?? null;
  useEffect(() => {
    setViewerDoc(null);
  }, [selectedIdForViewer, projectView]);

  // A new chat starts from the start screen (home) or from the project's own composer, like Claude.ai.
  const startNew = (projectId: string | null = null) => {
    abortStream();
    setSidebarOpen(false);
    if (projectId) {
      openProject(projectId);
      return;
    }
    setSelected(null);
    dispatch({ type: "reset" });
    setProjectView(null);
    navigate("/");
  };

  const openProject = (id: string) => {
    abortStream();
    setSelected(null);
    dispatch({ type: "reset" });
    setProjectView(id);
    setSidebarOpen(false);
    navigate("/");
  };

  const newProject = async (visibility: "private" | "shared" = "private") => {
    try {
      const p = await createProject({ name: visibility === "shared" ? "New shared project" : "New project", visibility });
      setProjects((prev) => [...prev, p].sort((a, b) => a.name.localeCompare(b.name)));
      openProject(p.id);
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 401)) setListError("Could not create the project.");
    }
  };

  const projectUpdated = (p: Project) => setProjects((prev) => prev.map((x) => (x.id === p.id ? p : x)).sort((a, b) => a.name.localeCompare(b.name)));

  const renameProject = async (id: string, name: string) => {
    try {
      projectUpdated(await updateProject(id, { name }));
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 401)) setListError("Could not rename the project.");
    }
  };

  const removeProject = async (id: string) => {
    try {
      await deleteProject(id);
      setProjects((prev) => prev.filter((p) => p.id !== id));
      setConversations((prev) => prev.map((c) => (c.projectId === id ? { ...c, projectId: null } : c)));
      setProjectView(null);
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 401)) setListError("Could not delete the project.");
    }
  };

  const changeModel = async (alias: string) => {
    if (!selected) return;
    try {
      const updated = await updateConversation(selected.id, { modelAlias: alias });
      // A model chosen inside a conversation is also where the next one in that place starts.
      if (me) rememberModel(me.user.id, updated.projectId ?? "home", alias);
      setConversations((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
      setSelected(updated);
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 401)) setListError("Could not change the model.");
    }
  };

  const removeConversation = async (id: string) => {
    try {
      await deleteConversation(id);
      setConversations((prev) => prev.filter((c) => c.id !== id));
      if (selected?.id === id) {
        abortStream();
        setSelected(null);
        dispatch({ type: "reset" });
        navigate("/", { replace: true });
      }
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 401)) setListError("Could not delete the conversation.");
    }
  };

  const rename = async (id: string, title: string) => {
    try {
      const updated = await renameConversation(id, title);
      setConversations((prev) => prev.map((c) => (c.id === id ? updated : c)));
      if (selected?.id === id) setSelected(updated);
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 401)) setListError("Could not rename the conversation.");
    }
  };

  // A dropped stream or a server restart: the message is sent again once, by itself, a few seconds
  // later. The second failure is left to the person (the Retry button).
  const autoRetried = useRef(new Set<string>());
  const scheduleAutoRetry = (conv: Conversation, assistantId: string, text: string, attachments: AttachmentMeta[], delayMs: number) => {
    if (autoRetried.current.has(assistantId)) return;
    autoRetried.current.add(assistantId);
    window.setTimeout(() => {
      const m = chatRef.current.messages.find((x) => x.id === assistantId);
      // Only while that failed answer is still on screen, empty, and nothing else is streaming.
      if (!m || m.status !== "error" || m.text || chatRef.current.streaming || chatRef.current.conversationId !== conv.id) return;
      dispatch({ type: "remove_failed_turn", assistantId });
      void sendTo(conv, text, attachments);
    }, delayMs);
  };

  const sendTo = async (conv: Conversation, text: string, attachments: AttachmentMeta[] = []) => {
    const ac = new AbortController();
    abortRef.current = ac;
    const assistantId = localId("a");
    dispatch({ type: "send", text, attachments, userId: localId("u"), assistantId, authorName: authRef.current.status === "authed" ? authRef.current.me.user.name : undefined });
    try {
      for await (const ev of sendMessage(conv.id, text, ac.signal, attachments.map((a) => ({ id: a.id, name: a.name })))) {
        dispatch({ type: "sse", event: ev });
        if (ev.type === "error" && ev.data.code === "server_restart") scheduleAutoRetry(conv, assistantId, text, attachments, 6_000);
        if (ev.type === "done" && ev.data.title) {
          const title = ev.data.title;
          setConversations((prev) => prev.map((c) => (c.id === conv.id ? { ...c, title } : c)));
          setSelected((prev) => (prev && prev.id === conv.id ? { ...prev, title } : prev));
        }
      }
      dispatch({ type: "finish" });
    } catch (e) {
      if (ac.signal.aborted) {
        dispatch({ type: "stopped" });
      } else if (e instanceof ApiError && e.status === 401) {
        return;
      } else {
        const msg =
          e instanceof ApiError
            ? e.code === "quota_exceeded"
              ? "You have reached your daily quota."
              : e.code === "context_limit"
                ? e.message || "This conversation is too long. Please start a new one."
                : e.code === "conversation_busy"
                  ? "Someone else is sending a message in this conversation. Wait for the answer, then try again."
                  : "Could not send the message."
            : "Connection to the server was lost. Sending again in a moment…";
        dispatch({ type: "transport_error", message: msg });
        if (!(e instanceof ApiError)) scheduleAutoRetry(conv, assistantId, text, attachments, 4_000);
      }
    } finally {
      if (abortRef.current === ac) abortRef.current = null;
      // Refrescamos metadatos (contador de mensajes, modelo fijado tras un fallback).
      void refreshConversations();
    }
  };

  const send = (text: string, attachments: AttachmentMeta[] = []) => {
    if (!selected || chat.streaming) return;
    return sendTo(selected, text, attachments);
  };

  /** From the project page: create the conversation in the project and send its first message. */
  const startInProject = async (projectId: string | null, text: string, alias: string, files: File[] = []) => {
    abortStream();
    const conv = await createConversation(alias, projectId);
    const metas: AttachmentMeta[] = [];
    for (const file of files) {
      const contentType = attachmentType(file) ?? "application/octet-stream";
      const created = await createAttachment(conv.id, { name: file.name, size: file.size, contentType });
      await uploadFile(created.upload, file, () => {});
      metas.push({ id: created.id, name: created.name, contentType, size: file.size, pages: null });
    }
    ++loadSeq.current;
    setConversations((prev) => [conv, ...prev]);
    setSelected(conv);
    setProjectView(null);
    navigate(`/c/${conv.id}`);
    dispatch({ type: "load", conversationId: conv.id, messages: [] });
    void sendTo(conv, text, metas);
  };

  // Mantén `selected` sincronizado con la lista (pinnedModel, updatedAt...).
  useEffect(() => {
    if (!selected) return;
    const fresh = conversations.find((c) => c.id === selected.id);
    if (fresh && fresh !== selected) setSelected(fresh);
  }, [conversations, selected]);

  // Shared project: colleagues may be writing in the open conversation. While it is idle, the list is
  // refreshed every 15 seconds; when it reports more messages than are on screen, they are fetched.
  const selectedShared = !!selected?.projectId && (projects.find((p) => p.id === selected.projectId)?.visibility ?? "private") !== "private";
  const reloadMessages = useCallback(async (id: string) => {
    const seq = ++loadSeq.current;
    try {
      const r = await getConversation(id);
      if (seq !== loadSeq.current) return;
      setSelected(r.conversation);
      dispatch({ type: "load", conversationId: id, messages: r.messages });
    } catch {
      // The next refresh tries again; a 401 is handled by the unauthorized handler.
    }
  }, []);
  useEffect(() => {
    if (auth.status !== "authed" || !selected || !selectedShared || chat.streaming) return;
    const t = window.setInterval(() => void refreshConversations(), 15_000);
    return () => window.clearInterval(t);
  }, [auth.status, selected, selectedShared, chat.streaming, refreshConversations]);
  // One fetch per reported count: if the server's count and the messages on screen disagree for any
  // other reason, refetching would not change that, and the effect must not loop on it.
  const reloadedFor = useRef<{ id: string; count: number } | null>(null);
  useEffect(() => {
    if (!selected || !selectedShared || chat.streaming || loadingConv) return;
    if (chat.conversationId !== selected.id || selected.messageCount <= chat.messages.length) return;
    const done = reloadedFor.current;
    if (done && done.id === selected.id && done.count === selected.messageCount) return;
    reloadedFor.current = { id: selected.id, count: selected.messageCount };
    void reloadMessages(selected.id);
  }, [selected, selectedShared, chat.streaming, chat.conversationId, chat.messages.length, loadingConv, reloadMessages]);

  const stop = () => abortStream();

  const retry = (m: ChatMessage) => {
    const text = m.retryText;
    if (text === null || chat.streaming) return;
    if (m.status === "error") dispatch({ type: "remove_failed_turn", assistantId: m.id });
    void send(text, m.retryAttachments);
  };

  // ---- Render ----

  if (auth.status === "loading") {
    return (
      <main className="center-screen" aria-busy="true">
        <p className="muted">Loading…</p>
      </main>
    );
  }

  if (auth.status === "error") {
    return (
      <main className="center-screen">
        <p role="alert">{auth.message}</p>
        <button type="button" className="btn btn-primary" onClick={() => void bootstrap()}>
          Retry
        </button>
      </main>
    );
  }

  if (auth.status === "anon") {
    if (route === "/documentation") return <Docs backLabel="Sign in" backTo="/login" />;
    return <LoginPage reason={auth.reason} onSignedIn={() => { announceAuthChange(); void bootstrap(); }} />;
  }

  const me = auth.me;
  const isAdmin = me.user.roles.includes("admin");
  const trainingBlocked = !!me.training?.required && !me.training.complete;

  // Pages opened from the sidebar keep the sidebar beside them (like Claude); the chat is the default.
  const page =
    route === "/documentation" ? (
      <div className="page-scroll"><Docs backLabel="Back to the assistant" backTo="/" me={me} /></div>
    ) : route === "/training" ? (
      <div className="page-scroll">
        <Suspense
          fallback={
            <main className="center-screen" aria-busy="true">
              <p className="muted">Loading…</p>
            </main>
          }
        >
          <TrainingCoursePage me={me} onExit={() => navigate("/")} />
        </Suspense>
      </div>
    ) : route === "/admin" && isAdmin ? (
      <div className="page-scroll"><AdminPage me={me} onBack={() => navigate("/")} /></div>
    ) : route === "/import" ? (
      <div className="page-scroll">
        <ImportPage
          me={me}
          onBack={() => navigate("/")}
          onImported={() => {
            void refreshConversations();
            void refreshProjects();
          }}
        />
      </div>
    ) : null;

  return (
    <>
      {(
        <div className={`shell${sidebarHidden ? " sidebar-hidden" : ""}`} style={{ "--sidebar-w": `${sidebarWidth}px` } as React.CSSProperties}>
          {sidebarOpen && <div className="scrim only-mobile" onClick={() => setSidebarOpen(false)} aria-hidden="true" />}
          <Sidebar
            me={me}
            conversations={conversations}
            projects={projects}
            selectedId={selected?.id ?? null}
            projectViewId={projectView}
            open={sidebarOpen}
            onClose={() => setSidebarOpen(false)}
            onSelect={(id) => void selectConversation(id)}
            onNew={() => startNew(null)}
            onDelete={(id) => void removeConversation(id)}
            onDeleteProject={(id) => void removeProject(id)}
            onCollapse={() => setHidden(true)}
            activeHref={route === "/admin" ? "/admin" : null}
            onRename={rename}
            onRenameProject={renameProject}
            onOpenProject={openProject}
            onNewProject={(visibility) => void newProject(visibility)}
            onNewInProject={(id) => startNew(id)}
            onLogout={() => void doLogout(null)}
            onAdmin={() => navigate("/admin")}
            onDocs={() => navigate("/documentation")}
            onTraining={() => navigate("/training")}
            onImport={() => navigate("/import")}
          />
          <div className="sidebar-resizer only-desktop" role="separator" aria-orientation="vertical" aria-label="Resize sidebar" onPointerDown={startResize} onDoubleClick={() => { setSidebarWidth(272); try { localStorage.setItem("hx.sidebar.width", "272"); } catch { /* private window */ } }} />
          <div className="main">
            {sidebarHidden && (
              <button type="button" className="icon-btn sidebar-show only-desktop" onClick={() => setHidden(false)} aria-label="Show sidebar" title="Show sidebar">
                <Icon name="panel" size={18} />
              </button>
            )}
            <div className="topbar only-mobile">
              <button type="button" className="btn" onClick={() => setSidebarOpen(true)} aria-expanded={sidebarOpen} aria-controls="sidebar">
                ☰ Conversations
              </button>
            </div>
            {listError && (
              <p className="notice notice-error" role="alert">
                {listError}{" "}
                <button type="button" className="btn btn-small" onClick={() => setListError(null)}>
                  Dismiss
                </button>
              </p>
            )}
            {page ? (
              page
            ) : trainingBlocked ? (
              <TrainingGate me={me} onRefresh={() => void refreshMe()} />
            ) : projectView && projects.some((p) => p.id === projectView) ? (
              <ProjectPage
                project={projects.find((p) => p.id === projectView)!}
                conversations={conversations.filter((c) => c.projectId === projectView)}
                models={me.catalog.models}
                maxMb={me.limits.attachments?.knowledgeMaxMb ?? 20}
                uploadsEnabled={me.limits.attachments?.enabled ?? false}
                attachments={me.limits.attachments?.enabled ? me.limits.attachments : null}
                onBack={() => setProjectView(null)}
                onOpenConversation={(id) => void selectConversation(id)}
                defaultAlias={me.catalog.defaultAlias}
                onStartConversation={(text, alias, files) => startInProject(projectView, text, alias, files)}
                onUpdated={projectUpdated}
                onDelete={() => void removeProject(projectView)}
                meId={me.user.id}
              />
            ) : selected ? (
              <DocumentViewerContext.Provider value={setViewerDoc}>
                <div className={`split${viewerDoc ? " with-viewer" : ""}${viewerDoc && viewerWide ? " viewer-wide" : ""}`}>
                  <ChatPanel
                    me={me}
                    conversation={selected}
                    projectName={selected.projectId ? projects.find((p) => p.id === selected.projectId)?.name ?? null : null}
                    state={chat}
                    loading={loadingConv}
                    onSend={(t, a) => void send(t, a)}
                    onStop={stop}
                    onRetry={retry}
                    onChangeModel={(alias) => void changeModel(alias)}
                    onOpenProject={selected.projectId ? () => openProject(selected.projectId!) : undefined}
                    shared={selectedShared}
                  />
                  {viewerDoc && <DocumentViewer doc={viewerDoc} expanded={viewerWide} onToggleExpand={() => setViewerWide((v) => !v)} onClose={() => setViewerDoc(null)} />}
                </div>
              </DocumentViewerContext.Provider>
            ) : (
              <div className="panel-center drop-zone" ref={homeRef}>
                <div className="home-start">
                  <p className="eyebrow">{brand.productName}</p>
                  <h1>Hello, {me.user.name}</h1>
                  <p className="muted home-lead">What are you working on today?</p>
                  <StartComposer models={me.catalog.models} defaultAlias={me.catalog.defaultAlias} remember={{ userId: me.user.id, place: "home" }} attachments={me.limits.attachments?.enabled ? me.limits.attachments : null} placeholder="Write a message…" onStart={(text, alias, files) => startInProject(null, text, alias, files)} dropZone={homeRef} />
                  <p className="muted small home-hint">Patient information stays in this assistant; review every answer before you use it.</p>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
      {idle.secondsLeft !== null && idle.secondsLeft > 0 && (
        <IdleWarning secondsLeft={idle.secondsLeft} onContinue={idle.reset} onLogout={() => void doLogout(null)} />
      )}
      {newVersion && <UpdateBanner onReload={() => window.location.reload()} />}
    </>
  );
}
