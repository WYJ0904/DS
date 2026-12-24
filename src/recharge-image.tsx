import { useEffect, useState } from "react";

export function RechargeImage({ context, orderId, image, staff, alt, width, height }: {
  context: string; orderId: string; image: "qr" | "payment_evidence"; staff?: boolean;
  alt: string; width: number; height?: number;
}) {
  const [result, setResult] = useState<{ orderId: string; url: string | null }>();
  const url = result?.orderId === orderId ? result.url : undefined;
  useEffect(() => {
    const controller = new AbortController();
    const endpoint = staff ? "/api/admin/recharge" : "/api/account/recharge";
    const params = new URLSearchParams({ orderId, image });
    const authorization = staff ? "X-DS-Admin-Context" : "X-DS-Account-Context";
    let localUrl: string | undefined;
    void fetch(endpoint + "?" + params, {
      credentials: "same-origin", cache: "no-store", signal: controller.signal,
      headers: { "X-DS-CSRF": "1", [authorization]: context },
    }).then(async response => {
      if (!response.ok || !/^image\/(png|jpeg)$/u.test(response.headers.get("Content-Type") ?? "")) throw new Error("IMAGE_UNAVAILABLE");
      const blob = await response.blob();
      if (controller.signal.aborted) return;
      localUrl = URL.createObjectURL(blob);
      setResult({ orderId, url: localUrl });
    }).catch(() => {
      if (!controller.signal.aborted) setResult({ orderId, url: null });
    });
    return () => {
      controller.abort();
      if (localUrl) URL.revokeObjectURL(localUrl);
    };
  }, [context, orderId, image, staff]);
  if (url === undefined) return <p role="status">正在读取图片…</p>;
  if (!url) return <p role="status">图片暂时无法读取。</p>;
  return <img src={url} alt={alt} width={width} height={height} />;
}
