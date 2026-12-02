// Provider-owned artwork from Google's Identity branding guide and Microsoft's Outlook product page.
import googleMark from "./assets/google-g.png";
import outlookMark from "./assets/microsoft-outlook.svg";

export function CalendarProviderIcon({ provider }: { provider: "google" | "outlook" }) {
  const google = provider === "google";
  return (
    <img
      src={google ? googleMark : outlookMark}
      width={18}
      height={18}
      alt=""
      aria-hidden="true"
      style={{
        flexShrink: 0,
        objectFit: "contain",
        ...(google && { backgroundColor: "#fff", borderRadius: "50%", padding: 1, boxSizing: "border-box" }),
      }}
    />
  );
}
