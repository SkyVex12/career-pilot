import React, { useContext } from "react";
import { Text, type TextProps } from "react-native";
import { answerNote } from "../shared/answerNote";
import { describeAnswerMarker, spokenSources } from "../shared/spokenSources";
import { displayedGuidance, type Guidance } from "./liveState";
import { Theme, Txt } from "./ui";

/** Keep the whole answer selectable, including the confirmation in its original position. */
export function GuidanceText({ question, style }: { question: Guidance; style?: TextProps["style"] }) {
  const c = useContext(Theme);
  const { text, notice, sourceLabels = [] } = displayedGuidance(question);
  const spoken = spokenSources(text);
  const note = answerNote(spoken.text);
  const markers = spoken.ids.map(describeAnswerMarker);
  return (
    <>
      <Txt selectable style={style}>
        {note ? (
          <>
            {note.before}
            <Text style={{ color: c.muted, fontStyle: "italic" }}>
              <Text style={{ fontWeight: "700", fontStyle: "normal" }}>{note.label}</Text>
              {note.body}
            </Text>
          </>
        ) : spoken.text}
      </Txt>
      {sourceLabels.length ? <Txt muted selectable>Sources · {sourceLabels.join(" · ")}</Txt> : null}
      {markers.length ? (
        <Txt muted selectable accessibilityLabel={"Answer markers. " + markers.map(m => m.accessibilityLabel).join(" ")}>
          Answer markers · {markers.map(m => m.text).join(" · ")}
        </Txt>
      ) : null}
      {notice ? <Txt muted>{notice}</Txt> : null}
    </>
  );
}
