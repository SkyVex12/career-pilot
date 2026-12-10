import type { ReactNode } from "react";
import { IconButton } from "./ui";
import { Icon } from "./ui/Icon";

export function ProjectChatPanelHeader({ overlay, onClose, children }: {
  overlay: boolean;
  onClose?: () => void;
  children?: ReactNode;
}) {
  return <header className={"project-chat-panel-header" + (overlay ? " ov-answer-head" : "")}>
    <h2 className={overlay ? "ov-pane-head" : undefined}>Project AI</h2>
    {children}
    {onClose && <IconButton label="Close Project AI" size="sm" onClick={onClose} icon={<Icon name="close" size={16} />} />}
  </header>;
}
