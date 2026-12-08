import { Field, Select } from "./ui";
import { Icon } from "./ui/Icon";
import { projectAIModelCatalog, type ProjectAIOptions, type WorkAgent, type WorkEffort } from "./workConnector";
import "./projectAIModelPicker.css";

interface ProjectAIModelPickerProps {
  provider: Exclude<WorkAgent, "acp">;
  value: ProjectAIOptions;
  onChange: (options: ProjectAIOptions) => void;
  disabled?: boolean;
  compact?: boolean;
  inherited?: boolean;
}

export function ProjectAIModelPicker({ provider, value, onChange, disabled, compact = false, inherited = false }: ProjectAIModelPickerProps) {
  const models = projectAIModelCatalog.models[provider];
  const effortHint = provider === "claude"
    ? "Claude Code on the work laptop selects the model version. Older models may require CLI effort default."
    : undefined;
  const externalModel = value.model && !models.some(model => model.id === value.model) ? value.model : null;
  const modelLabel = models.find(model => model.id === value.model)?.label ?? value.model ?? "CLI default";
  const effortLabel = projectAIModelCatalog.efforts.find(effort => effort.id === value.effort)?.label ?? "CLI default";
  const source = inherited ? "Using the project defaults." : "Using this session’s settings.";
  const modelHelp = compact ? `Model set to ${modelLabel}. ${source}` : undefined;
  const effortHelp = compact
    ? [`Reasoning effort set to ${effortLabel}. ${source}`, effortHint].filter(Boolean).join(" ")
    : effortHint;
  return (
    <div className={compact ? "project-ai-model-picker project-ai-model-picker-compact" : "project-ai-model-picker"}>
      <Field label="Model" hideLabel={compact} hint={modelHelp}>
        <Select value={value.model ?? ""} disabled={disabled} title={modelHelp ?? "Model"}
          popupClassName={compact ? "project-ai-toolbar-menu" : undefined} popupMinWidth={compact ? 180 : undefined}
          displayValue={compact ? <><Icon name="layers" size={14} /><span>{modelLabel}</span></> : undefined}
          onChange={event => onChange({ ...value, model: event.target.value || null })}>
          <option value="">CLI model default</option>
          {externalModel && <option value={externalModel} disabled>{externalModel}</option>}
          {models.map(model => <option key={model.id} value={model.id}>{model.label}</option>)}
        </Select>
      </Field>
      <Field label="Reasoning effort" hideLabel={compact} hint={effortHelp}>
        <Select value={value.effort ?? ""} disabled={disabled} title={compact ? effortHelp : "Reasoning effort"}
          popupClassName={compact ? "project-ai-toolbar-menu" : undefined} popupMinWidth={compact ? 156 : undefined}
          displayValue={compact ? <><Icon name="sliders" size={13} /><span>{effortLabel}</span></> : undefined}
          onChange={event => onChange({ ...value, effort: (event.target.value || null) as WorkEffort | null })}>
          <option value="">CLI effort default</option>
          {projectAIModelCatalog.efforts.map(effort => <option key={effort.id} value={effort.id}>{effort.label}</option>)}
        </Select>
      </Field>
    </div>
  );
}
