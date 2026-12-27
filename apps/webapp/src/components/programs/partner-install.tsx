import { Link } from "@tanstack/react-router";
import { useIsWorkspaceAdmin } from "@refref/ui/hooks/use-workspace-admin";
import { config } from "../../lib/config";
import { useUrlWorkspaceId } from "../../lib/console";
import { tr } from "../../lib/partner-language";
import { CodeBlock } from "../code-block";
import { linkStyle } from "../partner/directory";

const assets = `${config.partnerOrigin}/assets`;
const api = `${config.partnerOrigin}/tracking`;

// IDs are opaque and can come from an imported installation. In particular,
// an ID containing a closing script tag cannot end the merchant's inline JS.
function literal(id: string) {
  return JSON.stringify(id).replaceAll("<", "\\u003c");
}

export function PartnerInstall({ projectId, programId, serverTracking, offer }: {
  projectId: string; programId: string; serverTracking: boolean; offer: boolean;
}) {
  const workspaceId = useUrlWorkspaceId();
  const admin = useIsWorkspaceAdmin();
  const product = literal(projectId);
  const ids = `const productId = ${product};\nconst programId = ${literal(programId)};`;
  return <section className="space-y-4">
    <h2 className="text-base font-semibold">{tr("Установка на вашем сайте", "Install on your site")}</h2>
    <div className="grid gap-3 sm:grid-cols-2">
      <div className="min-w-0">{tr("ID проекта", "Project ID")}<CodeBlock code={projectId} label="project ID" /></div>
      <div className="min-w-0">{tr("ID программы", "Program ID")}<CodeBlock code={programId} label="program ID" /></div>
    </div>
    <p>{tr("Ссылки", "Links")}: <code>{config.partnerOrigin}/r/</code> · API: <code>{api}</code> · JS: <code>{assets}/</code></p>
    {admin && <Link className={linkStyle} preload={false} to="/$workspaceId/$projectId/settings/secrets" params={{ workspaceId, projectId }}>
      {tr("Открыть секреты этого проекта", "Open this project’s secrets")}</Link>}
    <p>{tr("Ключи API и секрет подписи храните только на сервере. Используйте данные одной среды.",
      "Keep API keys and signing credentials on your server. Use the same environment throughout.")}</p>
    {offer ? <p>{tr("Для предложения используйте серверные операции offer с отдельным доступом. Не подключайте к нему классический виджет или оплату V1.",
      "Use the server offer operations with dedicated access. Do not use a classic widget or V1 purchase for an offer.")}</p> : <>
      <h3 className="font-medium">{tr("Браузер · страница входа", "Browser · landing page")}</h3>
      <p>{tr("После согласия загрузите скрипт. Пометьте свою форму регистрации атрибутом data-refref для скрытого поля refcode.",
        "Load after consent. Add data-refref to your same-origin signup form for a hidden refcode field.")}</p>
      <CodeBlock label="attribution script" code={`<script src="${assets}/attribution.v1.js"></script>`} />
      {serverTracking ? <>
        <h3 className="font-medium">{tr("Сервер · зафиксированные условия", "Server · frozen checkout")}</h3>
        <p>{tr("До оплаты проверьте код отдельным ключом resolve. Зафиксируйте принятые условия и цену в заказе. После оплаты отправьте тот же снимок и сумму в минимальных единицах с ключом purchase. Не подменяйте отказ оплатой V1.",
          "Resolve the code before checkout with a resolve key. Save the accepted snapshot and pricing with the order. After payment, send that snapshot and the paid minor units with a purchase key. Never fall back to V1.")}</p>
        <CodeBlock label="frozen checkout" code={`import { RefRefAPIClient } from "@refref/better-auth";
${ids}
const apiUrl = ${literal(api)};
export async function resolve(customerExternalId, code) {
  const client = new RefRefAPIClient(process.env.REFREF_RESOLVE_KEY, apiUrl);
  const result = await client.resolveReferral({ productId, programId, customerExternalId, code });
  if (!result.success) throw new Error("Resolve refused");
  return result.data;
}
export async function paid(order) {
  const client = new RefRefAPIClient(process.env.REFREF_PURCHASE_KEY, apiUrl);
  const { userId, customer, orderId, orderAmountMinor, currency, referralSnapshot } = order;
  const result = await client.trackPurchase({ productId, programId, timestamp: order.paidAt,
    payload: { userId, customer, orderId, orderAmountMinor, currency, referralSnapshot } });
  if (!result.success) throw new Error("Reconcile the order before retrying");
  return result.data;
}`} />
      </> : <>
        <h3 className="font-medium">{tr("Сервер · регистрация и оплата", "Server · signup and purchase")}</h3>
        <p>{tr("Выберите один источник регистрации: вызов вручную, плагин Better Auth или первый вход через виджет. Не дублируйте событие. Для оплаты V1 сумма указана в основных единицах.",
          "Use one signup source: manual tracking, the Better Auth plugin or automatic first widget entry. Do not send duplicate events. V1 purchase amounts use major units.")}</p>
        <CodeBlock label="classic tracking" code={`import { extractRefcodeFromRequest, RefRefAPIClient } from "@refref/better-auth";
${ids}
const client = new RefRefAPIClient(process.env.REFREF_CLASSIC_KEY, ${literal(api)});
export async function signup(request, userId) {
  const refcode = extractRefcodeFromRequest(request);
  const result = await client.trackSignup({ productId, programId,
    timestamp: new Date().toISOString(), payload: { userId, refcode } });
  if (!result.success) throw new Error("Signup not confirmed");
  return result.data;
}
export async function paid(userId, orderId, orderAmount, currency) {
  const result = await client.trackPurchase({ productId, programId,
    timestamp: new Date().toISOString(), payload: { userId, orderId, orderAmount, currency } });
  if (!result.success) throw new Error("Reconcile the order before retrying");
  return result.data;
}`} />
        <h3 className="font-medium">{tr("Сервер · доступ к виджету", "Server · widget access")}</h3>
        <p>{tr("Реализуйте GET /refref/widget-token для авторизованного пользователя. Берите внешний ID только из проверенной сессии, не из запроса.",
          "Implement GET /refref/widget-token for signed-in customers. Take the external ID only from the verified session, never from request parameters.")}</p>
        <CodeBlock label="widget authorization" code={`import { SignJWT } from "jose";
export async function authorize(viewer) {
  if (!viewer?.externalId) return new Response(null, { status: 401 });
  const signingKey = process.env.REFREF_WIDGET_SIGNING_KEY;
  if (!signingKey) throw new Error("Missing signing key");
  const token = await new SignJWT({ productId: ${product} })
    .setProtectedHeader({ alg: "HS256" }).setSubject(viewer.externalId)
    .setIssuedAt().setExpirationTime("5m")
    .sign(new TextEncoder().encode(signingKey));
  return Response.json({ token }, { headers: { "Cache-Control": "no-store" } });
}`} />
        <h3 className="font-medium">{tr("Браузер · виджет", "Browser · widget")}</h3>
        <p>{tr("Сервер выбирает первую активную программу проекта по дате создания. Проверьте, что она классическая и доступна. ID программы из браузера не выбирает её. Ссылку выдаёт только успешный init.",
          "The server selects the project’s first active program by creation time. Check that it is an eligible classic program. A browser program ID cannot select it. Only a successful init issues a link.")}</p>
        <CodeBlock label="classic widget" code={`<script src="${assets}/widget.v1.js"></script>
<script>
(async () => {
  const response = await fetch("/refref/widget-token", {
    credentials: "same-origin", redirect: "error", cache: "no-store"
  });
  if (!response.ok) throw new Error("Authorization refused");
  const { token } = await response.json();
  if (!token) throw new Error("Missing authorization");
  await window.RefRef.init({ productId: ${product}, participantId: crypto.randomUUID(),
    apiUrl: ${literal(api)}, token });
})().catch(() => console.error("Referral widget unavailable"));
</script>`} />
      </>}
    </>}
    {config.docsOrigin && <div className="flex flex-wrap gap-4">
      <a className={linkStyle} href={`${config.docsOrigin}/docs/platform/setup-affiliate-program`} target="_blank" rel="noopener noreferrer">{tr("Руководство", "Setup guide")}</a>
      <a className={linkStyle} href={`${config.docsOrigin}/docs/api/partner`} target="_blank" rel="noopener noreferrer">{tr("Партнёрский API", "Partner API")}</a>
    </div>}
  </section>;
}
