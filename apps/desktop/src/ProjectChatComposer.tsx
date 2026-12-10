import { useId, useLayoutEffect, useState, type ReactNode, type RefObject } from "react";
import { ProjectAIModelPicker } from "./ProjectAIModelPicker";
import { Icon, type IconName } from "./ui/Icon";
import { IconButton } from "./ui";
import { projectAIOptions, supportsProjectAIOptions, type ProjectAIOptions, type WorkConnector } from "./workConnector";

export const evidenceQuestion = "Show me the source evidence for that answer.";
export const summaryQuestion = "Give me a one-sentence version I can use in the meeting.";
export const entryQuestion = "Where is the main entry point for this project?";

interface ComposerProps {
  connector?: WorkConnector;
  disabledHint: string;
  options: ProjectAIOptions | null;
  onOptionsChange: (options: ProjectAIOptions | null) => void;
  editor: RefObject<HTMLTextAreaElement | null>;
  text: string;
  onTextChange: (text: string) => void;
  replyTo?: string;
  onNewQuestion: () => void;
  onSend: (question: string, asReply: boolean, keepDraft?: boolean) => void;
  notice: string;
  usage: ReactNode;
  recovery: ReactNode;
}
interface Command { name: string; label: string; icon: IconName; question?: string; needsReply?: boolean; }
const commands: Command[] = [
  { name: "evidence", label: "Show evidence", icon: "files", question: evidenceQuestion, needsReply: true },
  { name: "summarize", label: "Summarize for the meeting", icon: "textLength", question: summaryQuestion, needsReply: true },
  { name: "new", label: "Start a new question", icon: "plus" },
  { name: "entry", label: "Find the project entry point", icon: "compass", question: entryQuestion },
];

export function ProjectChatComposer({ connector, disabledHint, options, onOptionsChange, editor, text, onTextChange, replyTo, onNewQuestion, onSend, notice, usage, recovery }: ComposerProps) {
  const menuId = useId();
  const hintId = useId();
  const [showCommands, setShowCommands] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const slashQuery = /^\/[a-z]*$/i.test(text) ? text.slice(1).toLowerCase() : null;
  const matches = commands.filter(command => (!command.needsReply || replyTo) && (slashQuery === null || command.name.startsWith(slashQuery)));
  const expanded = Boolean(connector && showCommands && matches.length);
  const current = Math.min(highlight, matches.length - 1);

  // Grow with wrapped lines in embedded WebViews until the CSS height cap.
  useLayoutEffect(() => {
    const field = editor.current;
    if (!field) return;
    function fit() {
      if (!field || !field.clientWidth) return;
      field.style.height = "auto";
      field.style.height = field.scrollHeight + "px";
    }
    fit();
    if (typeof ResizeObserver === "undefined") return;
    let width = field.clientWidth;
    const observer = new ResizeObserver(() => {
      if (field.clientWidth !== width) { width = field.clientWidth; fit(); }
    });
    observer.observe(field);
    return () => observer.disconnect();
  }, [editor, text, connector?.id]);

  function selectCommand(command: Command) {
    setShowCommands(false);
    if (command.question) onSend(command.question, Boolean(command.needsReply), Boolean(text && slashQuery === null));
    else {
      if (slashQuery !== null) onTextChange("");
      onNewQuestion();
    }
    editor.current?.focus();
  }

  function send() {
    if (expanded) selectCommand(matches[current]);
    else if (connector && text.trim()) onSend(text, Boolean(replyTo));
  }

  return (
    <form className="project-chat-compose" onSubmit={event => { event.preventDefault(); send(); }}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setShowCommands(false); }}>
      {recovery}
      {notice && <p role="status">{notice}</p>}
      <div className="project-chat-input">
        {expanded && <div className="project-chat-commands" role="listbox" id={menuId} aria-label="Project commands">
          {matches.map((command, index) => <button type="button" key={command.name} id={menuId + "-" + index} role="option" tabIndex={-1}
            aria-label={command.label} aria-selected={current === index} onMouseEnter={() => setHighlight(index)}
            onMouseDown={event => event.preventDefault()} onClick={() => selectCommand(command)}>
            <Icon name={command.icon} size={15} /><span>{command.label}</span><code>/{command.name}</code>
          </button>)}
        </div>}
        {replyTo && <div className="project-chat-reply-target">
          <Icon name="restore" size={13} /><span title={replyTo}>Replying to {replyTo}</span>
          <IconButton size="sm" label="Start a new question" icon={<Icon name="close" size={12} />}
            onClick={() => { onNewQuestion(); editor.current?.focus(); }} />
        </div>}
        <textarea ref={editor} aria-label="Project question" value={connector ? text : ""} disabled={!connector} maxLength={4000} rows={1}
          aria-describedby={hintId} aria-autocomplete="list" aria-controls={expanded ? menuId : undefined}
          aria-activedescendant={expanded ? menuId + "-" + current : undefined}
          placeholder={connector ? replyTo ? "Ask a follow-up…" : "Ask about this project…" : disabledHint}
          onChange={event => {
            const next = event.target.value;
            onTextChange(next); setShowCommands(/^\/[a-z]*$/i.test(next)); setHighlight(0);
          }}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (expanded) {
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault(); event.stopPropagation();
                setHighlight((current + matches.length + (event.key === "ArrowDown" ? 1 : -1)) % matches.length);
                return;
              }
              if (event.key === "Escape") {
                event.preventDefault(); event.stopPropagation(); setShowCommands(false); return;
              }
              if (event.key === "Tab") setShowCommands(false);
            }
            if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); event.stopPropagation(); send(); }
          }} />
        <span className="project-chat-sr" id={hintId}>{connector ? "Enter sends. Shift+Enter adds a line. Type / for project commands." : disabledHint}</span>
        <div className="project-chat-compose-bar">
          <button className="project-chat-command-toggle" type="button" aria-label="Project commands" title="Project commands (/)"
            aria-haspopup="listbox" aria-controls={expanded ? menuId : undefined} aria-expanded={expanded} disabled={!connector}
            onClick={() => { setHighlight(0); setShowCommands(!expanded); editor.current?.focus(); }}>
            <span aria-hidden="true">/</span>
          </button>
          <div className="project-chat-options">
            {connector && supportsProjectAIOptions(connector) && <ProjectAIModelPicker compact inherited={!options} provider={connector.agent}
              value={options ?? projectAIOptions(connector)} onChange={onOptionsChange} />}
          </div>
          {connector && options && <IconButton label="Use project defaults" size="sm" icon={<Icon name="restore" size={13} />}
            onClick={() => onOptionsChange(null)} />}
          {usage}
          <button type="submit" aria-label="Ask work laptop" title="Send question (Enter)" className="project-chat-send"
            disabled={!connector || !text.trim()}><Icon name="arrow" size={18} /></button>
        </div>
      </div>
    </form>
  );
}
