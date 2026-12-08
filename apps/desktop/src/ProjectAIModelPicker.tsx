import { Field, Select } from "./ui";
import { projectAIModelCatalog, type ProjectAIOptions, type WorkAgent, type WorkEffort } from "./workConnector";
import "./projectAIModelPicker.css";

interface ProjectAIModelPickerProps {
  provider: WorkAgent;
  value: ProjectAIOptions;
  onChange: (options: ProjectAIOptions) => void;
  disabled?: boolean;
  compact?: boolean;
}

export function ProjectAIModelPicker({ provider, value, onChange, disabled, compact = false }: ProjectAIModelPickerProps) {
  const models = projectAIModelCatalog.models[provider];
  const effortHint = provider === "claude"
    ? "Claude Code on the work laptop selects the model version. Older models may require CLI effort default."
    : undefined;
  const externalModel = value.model && !models.some(model => model.id === value.model) ? value.model : null;
  return (
    <div className={compact ? "project-ai-model-picker project-ai-model-picker-compact" : "project-ai-model-picker"}>
      <Field label="Model" hideLabel={compact}>
        <Select value={value.model ?? ""} disabled={disabled} title="Model"
          onChange={event => onChange({ ...value, model: event.target.value || null })}>
          <option value="">CLI model default</option>
          {externalModel && <option value={externalModel} disabled>{externalModel}</option>}
          {models.map(model => <option key={model.id} value={model.id}>{model.label}</option>)}
        </Select>
      </Field>
      <Field label="Reasoning effort" hideLabel={compact} hint={effortHint}>
        <Select value={value.effort ?? ""} disabled={disabled} title={compact && effortHint ? effortHint : "Reasoning effort"}
          onChange={event => onChange({ ...value, effort: (event.target.value || null) as WorkEffort | null })}>
          <option value="">CLI effort default</option>
          {projectAIModelCatalog.efforts.map(effort => <option key={effort.id} value={effort.id}>{effort.label}</option>)}
        </Select>
      </Field>
    </div>
  );
}
