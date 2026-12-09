import React, { useEffect, useRef, useState } from "react";
import { Alert, View } from "react-native";
import type { Api } from "./api";
import { parseInterviewFiles, type InterviewFile } from "./applicationData";
import { useWorkspaceRequests } from "./useWorkspaceRequests";
import { pickWorkspaceFile, type WorkspaceFile } from "./workspaceFiles";
import {
  Badge,
  Button,
  Card,
  IconButton,
  Loading,
  Notice,
  Row,
  Txt,
} from "./ui";

const statusLabels = {
  uploaded: "Awaiting processing",
  ingesting: "Reading file",
  ingested: "Ready",
  failed: "Couldn’t read file",
};

export function InterviewFiles({
  api,
  applicationId,
  visible,
  disabled,
  revision,
  onUpload,
}: {
  api: Api;
  applicationId: string | null;
  visible: boolean;
  disabled: boolean;
  revision: number;
  onUpload: (file: WorkspaceFile, replaceId?: string) => Promise<void>;
}) {
  const work = useWorkspaceRequests(api);
  const [files, setFiles] = useState<InterviewFile[] | null>(null);
  const [reload, setReload] = useState(0);
  const view = useRef(0);
  useEffect(
    () => () => {
      view.current++;
    },
    [api, applicationId, visible],
  );
  const active = visible && work.foreground && !disabled;
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const started = Date.now();
    async function load() {
      const rows = await work.read(async (request) =>
        parseInterviewFiles(
          await request("/documents", undefined, "GET", "reload"),
          applicationId,
        ),
      );
      if (cancelled || !rows) return;
      setFiles(rows);
      const reading = rows.some(
        (file) =>
          file.replacementStatus === "ingesting" ||
          file.status === "uploaded" ||
          file.status === "ingesting",
      );
      if (reading && Date.now() - started < 5 * 60_000)
        timer = setTimeout(load, 5000);
    }
    void load();
    return () => {
      cancelled = true;
      clearTimeout(timer);
      work.cancelRead();
    };
  }, [active, api, applicationId, reload, revision]);

  const locked = disabled || work.busy;
  async function choose(original?: InterviewFile) {
    const ticket = view.current;
    const picked = await work.mutate(() => pickWorkspaceFile("interview"));
    if (!picked || ticket !== view.current) return;
    if (picked.value) await onUpload(picked.value, original?.id);
    else setReload((count) => count + 1);
  }
  function remove(file: InterviewFile) {
    Alert.alert(
      `Remove ${file.name}?`,
      "This removes the file from your saved interview documents.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Remove",
          style: "destructive",
          onPress: async () => {
            const result = await work.mutate((request) =>
              request(
                `/documents/${encodeURIComponent(file.id)}`,
                undefined,
                "DELETE",
              ),
            );
            if (result) {
              setFiles(
                (rows) => rows?.filter((row) => row.id !== file.id) ?? null,
              );
              setReload((count) => count + 1);
            }
          },
        },
      ],
    );
  }
  return (
    <Card>
      <Row>
        <Txt style={{ flex: 1, fontSize: 18, fontWeight: "600" }}>
          {applicationId
            ? "Application interview files"
            : "General interview files"}
        </Txt>
        <IconButton
          label="Refresh interview files"
          icon="refresh"
          disabled={locked || work.loading}
          onPress={() => setReload((count) => count + 1)}
        />
      </Row>
      <Txt muted>Word, text-based PDF, Markdown or plain text.</Txt>
      <Button
        label="Upload file"
        icon="plus"
        secondary
        disabled={locked}
        onPress={() => void choose()}
      />
      {work.error ? <Notice tone="error">{work.error}</Notice> : null}
      {files === null && work.loading ? (
        <Loading label="Loading interview files" />
      ) : null}
      {files?.length === 0 ? <Txt muted>No interview files yet.</Txt> : null}
      {files?.map((file) => (
        <View key={file.id} style={{ gap: 6 }}>
          <Txt style={{ fontWeight: "600" }}>{file.name}</Txt>
          <Badge label={statusLabels[file.status]} />
          {file.replacementStatus === "ingesting" ? (
            <Txt muted>
              Reading {file.replacementName || "the replacement file"}.
            </Txt>
          ) : file.replacementStatus === "failed" ? (
            <Notice tone="error">
              Couldn’t read {file.replacementName || "the replacement file"}.{" "}
              {file.name} is still saved.
            </Notice>
          ) : null}
          <Row>
            <Button
              label="Replace file"
              accessibilityLabel={`Replace ${file.name}`}
              compact
              secondary
              disabled={
                locked ||
                file.replacementStatus === "ingesting" ||
                file.status === "ingesting"
              }
              onPress={() => void choose(file)}
            />
            <Button
              label="Remove file"
              accessibilityLabel={`Remove ${file.name}`}
              compact
              secondary
              danger
              disabled={locked}
              onPress={() => remove(file)}
            />
          </Row>
        </View>
      ))}
    </Card>
  );
}
