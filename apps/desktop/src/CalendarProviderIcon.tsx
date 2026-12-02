// Provider artwork from Google's Identity branding guide, Google's product CDN, and Microsoft's Outlook product page.
// Gmail: https://www.gstatic.com/images/branding/productlogos/gmail_2026/v2/web-64dp/logo_gmail_2026_color_1x_web_64dp.png
import gmailMark from "./assets/gmail.png";
import googleMark from "./assets/google-g.png";
import outlookMark from "./assets/microsoft-outlook.svg";

type CalendarProviderIconProps = {
  provider: "google" | "outlook";
  account?: boolean;
};

export function CalendarProviderIcon({ provider, account = false }: CalendarProviderIconProps) {
  const googleIdentity = provider === "google" && !account;
  const accountMark = provider === "google" ? gmailMark : outlookMark;
  return (
    <img
      src={googleIdentity ? googleMark : accountMark}
      width={18}
      height={18}
      alt=""
      aria-hidden="true"
      style={{
        flexShrink: 0,
        objectFit: "contain",
        ...(googleIdentity && { backgroundColor: "#fff", borderRadius: "50%", padding: 1, boxSizing: "border-box" }),
      }}
    />
  );
}
