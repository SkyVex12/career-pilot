import React from "react";
import { View } from "react-native";
import { Badge, Row, Txt } from "./ui";
import type { PracticeQuestion } from "./practiceState";

const readable = (value: string) => value.replaceAll("_", " ");

export function InterviewFeedback({
  attempt,
}: {
  attempt: PracticeQuestion["attempts"][number];
}) {
  return (
    <>
      {attempt.feedback ? (
        <>
          <Row>
            {Object.entries(attempt.feedback.dimensions).map(([key, value]) => (
              <Badge key={key} label={`${readable(key)} ${value}/4`} />
            ))}
          </Row>
          <Txt muted style={{ fontSize: 12 }}>
            Rubric {attempt.feedback.rubric_version}: 0 not demonstrated · 4
            strong.
          </Txt>
          {[
            ["What worked", attempt.feedback.strengths],
            ["Try next", attempt.feedback.improvements],
            ["Evidence", attempt.feedback.excerpts],
            ["Limits", attempt.feedback.uncertainty],
          ].map(([label, values]) =>
            (values as string[]).length ? (
              <View key={label as string} style={{ gap: 4 }}>
                <Txt style={{ fontWeight: "600" }}>{label as string}</Txt>
                {(values as string[]).map((value, i) => (
                  <Txt key={i} muted>
                    {value}
                  </Txt>
                ))}
              </View>
            ) : null,
          )}
        </>
      ) : (
        <Txt muted>Feedback is not available for this attempt yet.</Txt>
      )}
      {attempt.comparison ? (
        <View style={{ gap: 7 }}>
          <Txt style={{ fontWeight: "600" }}>
            Compared with your previous attempt
          </Txt>
          <Txt muted>
            {attempt.comparison.note}{" "}
            {attempt.comparison.comparable
              ? "Comparable coaching conditions."
              : "Coaching differs."}
          </Txt>
          {attempt.comparison.summary ? (
            <Txt>{attempt.comparison.summary}</Txt>
          ) : null}
          {[
            ["Improved", attempt.comparison.improvements],
            ["Next", attempt.comparison.remaining_gaps],
            ["Recurring", attempt.comparison.recurring_gaps],
            ["Current evidence", attempt.comparison.evidence.current],
            ["Previous evidence", attempt.comparison.evidence.previous],
          ].map(([label, values]) =>
            (values as string[]).map((value, i) => (
              <Txt key={`${label}-${i}`} muted>
                {label as string}: {value}
              </Txt>
            )),
          )}
          {Object.entries(attempt.comparison.dimensions).map(([key, value]) => (
            <Txt key={key} muted>
              {readable(key)}: {value.previous} → {value.current}
            </Txt>
          ))}
        </View>
      ) : null}
    </>
  );
}
