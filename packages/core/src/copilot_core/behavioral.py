"""Optional guidance for behavioral interview questions about decisions and setbacks."""

import re


def decision_guidance(question: str) -> str | None:
    text = " ".join(question.lower().replace("\u2019", "'").split())
    if re.search(
        r"\b(?:disagree\w*|conflict|persuad\w*|changed? your mind|other design|different view)\b",
        text,
    ):
        return (
            "Explain the choice the people actually faced. Give their stated positions, the "
            "action you took to make a decision, and what the evidence changed. For a follow-up, "
            "start with the specific part asked for. Describe another person's reasoning only if "
            "they gave it. If the episode is missing, give one concrete example of how you'd "
            "handle the disagreement."
        )
    if re.search(
        r"\b(?:ambig\w*|unclear|competing|prioriti[sz]\w*|trade.?off|defer\w*|deliberately not)\b",
        text,
    ):
        return (
            "Start with what was uncertain or what competed for attention. Use the actual check or "
            "conversation that narrowed the choice, and say what you decided as a result. If the "
            "decision or its effect isn't known, end with what you would check. Keep the example "
            "small enough that someone can follow the decision as you speak."
        )
    if re.search(
        r"\b(?:missed (?:a |the )?deadline|serious (?:production )?outage|"
        r"angry (?:client|customer)|threatened to cancel|a failure|"
        r"your (?:failure|biggest setback)|went wrong)\b",
        text,
    ):
        return (
            "If the person's history contains this event, tell the part they personally handled. "
            "Otherwise give a short, specific 'I'd' example. Say who you'd talk to, what you'd do "
            "first, and what would show it helped. Use a relevant real skill where there is one. "
            "Keep the example hypothetical all the way through its outcome."
        )
    return None
