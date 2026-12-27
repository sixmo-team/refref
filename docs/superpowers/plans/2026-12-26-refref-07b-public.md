# P07b — Автономная справка, магазин ACME и сквозные проверки Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Восстановить полезные сценарии сайта, демонстрации, браузерных тестов и общих библиотек из B и F, сохранить реальные операции U и доказать границы каждого обещания.

**Architecture:** Расширить **существующие к началу этапа** экспорт и Playwright из P07 Task 6, три API из P07a и стенды P02. Сайт — необязательный отдельный каталог статических файлов. ACME — только одноразовый demo. Проверка classic идёт через отдельную страницу магазина P07a, не через подмену API у ACME. Публичный сайт не нужен ни одному потоку продукта.

**Tech Stack:** Node.js 24, pnpm 11.20.0, PostgreSQL 16, TypeScript, React, Next static export, Fumadocs MDX, AWS SDK S3, Vitest, Chromium/Playwright, Fastify и Base UI из целевого дерева.

**Spec:** [Объединение RefRef](../specs/2026-12-26-refref-union-design.md), [матрица S01–S46](../reports/2026-12-26-refref-selfhost.md), [C11–C13](../reports/2026-12-26-refref-matrix.md).

## Global Constraints

- **SKIPPED для локальной работы (P02.1 и внешние условия).** Отдельная копия сайта, S3, live-публикация и офлайн-стенд браузеров не нужны для правок исходников. Проверки чистой сборки и публикации не засчитывать по результатам dev-сервера. [Рабочая ветка и порядок проверок](../specs/2026-12-26-refref-union-design.md#локальная-разработка).

- Порядок: [P07](2026-12-26-refref-07-surfaces.md) → [P07a](2026-12-26-refref-07a-embed.md) → **P07b** → [P08](2026-12-26-refref-08-bridge.md). Работать в текущей ветке P01. Не исполнять команды в снимках, рабочем развёртывании, пользовательском браузере или с боевыми ключами. До каждого изменения графа — контроль допустимости, версий, хешей и лицензий P02; отдельный lock сайта, без обновления всего дерева. Коммиты ниже — выборочно по Task, без артефактов и чужих изменений.
- Пути от корня RefRef: `W=apps/www`, `H=W/app/(home)`, `C=W/components/ui`, `D=W/content/docs/platform`, `T=W/scripts`, `A=apps/acme/src`, `J=A/app/api`, `E=apps/e2e`, `S=E/sanity/tests`, `V=apps/webapp/src`, `I=packages/ui/src/components`, `R=packages/referral`. В командах `$SITE` — одноразовая отдельная копия W вне workspace без node_modules и out, `$SPEC` — проверенная копия трёх схем P07a. Использовать для неё `pnpm install --offline --frozen-lockfile --ignore-scripts` из P07, а не установку из сети. Синхронизировать только входы конкретного кейса; новые тесты включить в существующие runner, не плодить конфигурации.
- Браузерные команды ниже используют `pnpm -F @refref/e2e exec playwright test sanity/tests/<файл> --project=chromium -g '<имена>'`. Поднимать экспорт через `pnpm --dir "$SITE" serve` на выделенном loopback стенда сайта; тесты private, только demo и статического сайта запускать раздельно, без конфликта портов. Сборка и проверки — в окружениях P02 с локальными CA, Chromium, шрифтами и кэшем; трафик вне разрешённых адресов запрещён также на RED. Положительные тесты — с настоящими обработчиками, БД и HTTP, отрицательные сбои — управляемой недоступностью отдельной цели. Таймаут ограничен, ожидание по состоянию, без `waitForTimeout`, логов персональных данных, тела cookie, видео, скриншотов секретов или трасс с JWT.
- Контракт B/F/U служит источником кейса, не доказательством работы T. Для уже работающего U оставить зелёные контроли, RED получать на конкретном пробеле, не ломать потребителя искусственно. При каждом Verify дополнить `docs/superpowers/reports/parity.tsv` по P01: отдельные `selfhost:Snn`, соответствующие `feature:C11`, `feature:C12`, `feature:C13`, `sourceSuite,case,targetSuite,expected,owner,status,artifactDigest`. Зафиксировать отсутствие источника отдельно от результата теста. Проверка недоставленного исторического архива на синтетической статье не даёт статуса переноса реальных статей.

## Review Focus

1. Из пустой офлайн-копии W достижимы материалы и действующие инструкции, а не реклама Connect, пустой экран или старый query API key (Tasks 1–2).
2. Обрыв импорта и отказ получателя не публикуют неполный снимок, не показывают ложный успех и не раскрывают адрес (Tasks 3–4).
3. После сбоя регистрации, повторной покупки, смены пользователя, повтора webhook и отзыва — корректные эффекты с обеих сторон (Tasks 5–6).
4. Старые B-only утверждения проходят через работающие кабинеты и второй браузер, не через проверку слова Reward или наличие кнопки (Tasks 7–8).
5. Системы кодов остаются разными, клиентские пулы принадлежат создателю, источники и лицензии достижимы даже при отключённой рекламе (Tasks 9–10).

---

### Task 1: Собрать полезный сайт и офлайн-поиск (S01–S09, S12)

**Files:**
- Modify: `W/{package.json,source.config.ts,lib/metadata.ts,lib/source.ts,app/layout.tsx,app/layout.config.tsx,app/opengraph-image.tsx,app/api/search/route.ts,app/docs/layout.tsx,app/docs/[...slug]/page.tsx,app/community/page.tsx,app/github/page.tsx}`, `H/{page,layout,docs/page,changelog/page}.tsx`, `C/{hero2,feature-bento-1,feature-industry-types,feature-list-general,feature-reward-types,setup-steps,faq-general,overlapping-referral-widgets,cta-1,footer,changelog}.tsx`, `T/generate-sitemap.mts`, `D/meta.json` и платформенные MDX по списку ниже. Replace: `W/app/robots.txt` статическим `out/robots.txt` из той же команды, не двумя копиями.
- Test: `S/site.spec.ts`, Create `T/export.test.mjs`.

**Interfaces:** Consumes локальный `source.pageTree`, `staticGET` и `out` P07; `NEXT_PUBLIC_APP_URL` — проверенный origin сайта. Produces `/docs` → `/docs/platform`, прямые страницы, `/api/search`, `/sitemap.xml`, `/robots.txt`, локальный PNG Open Graph и две короткие страницы выбора `/github`, `/community`. Только необязательные `SITE_REPOSITORY_URL`, `SITE_COMMUNITY_URL` для явных ссылок. Не превращать адрес страницы в разрешение на запрос из браузера.

- [ ] **RED.** В `offlineWalk` и `platformRoutes` начинать у Home, не открывать только deep link. Пройти меню, футер, Help из P07 Task 4c с заданным и отсутствующим origin, все элементы дерева, оглавление и прямую загрузку после reload. В `docsSearch` через настоящий ввод найти точный термин из glossary и подраздел из self-hosting; неизвестный запрос и маркер только из blog не находятся. `sampleCards`: мышь и клавиатура выбирают все три примера, копия двух ссылок, запрет clipboard. `operatorIndex`: разобрать XML и пройти локальные href, fragment, image и metadata у сборки под новым origin и без origin.

  ```ts
  expect(new Set(indexUrls)).toEqual(new Set(publicHtmlUrls));
  expect(indexUrls).toHaveLength(new Set(indexUrls).size);
  expect(disallowedRequests).toEqual([]);
  await expect(page.getByRole('heading', { name: 'Glossary' })).toBeVisible();
  expect(await page.request.get('/docs/platform/not-a-topic').then(r => r.status())).toBe(404);
  ```

- [ ] **Run RED.** `pnpm --dir "$SITE" build && (cd "$SITE" && node --test scripts/export.test.mjs)`; на экспорте `pnpm -F @refref/e2e exec playwright test sanity/tests/site.spec.ts --project=chromium -g 'offlineWalk|platformRoutes|docsSearch|sampleCards'`. Искомые расхождения с портом F: старый host в robots, недостижимый anchor, кнопка показывает успех после отказа буфера, внешняя переадресация. Если сборка не доходит до экспорта, сначала изолировать причину P07, не считать это RED для навигации.
- [ ] **GREEN.** Одна локальная навигация из главной, CTA, футера и страниц справки. Сохранить Docs/Contact/Changelog, Home и прямой Blog; показывать страницу перехода со своим проверенным HTTPS-адресом источников/сообщества и явным действием, без автоперехода, prefetch и трекеров. Без настройки — локальные инструкции. Edit ведёт только к этому файлу в подтверждённой редакции, иначе убрать. Подменить сторонние картинки локальными проверенными ресурсами, отрисовать OG без сетевого шрифта, не менять `apps/auth/public/logo.svg`. На карточках — подпись «пример», вымышленные ссылки `.test`, без сетевого вызова, копия после `await writeText`, при отказе выделяемый текст. Не подключать неиспользуемый второй hero и не имитировать отправку в соцсеть. В Changelog разделить 28.04.2025 «анонс» и 22.10.2026 «не активировано»; не публиковать внутренние материалы из F.
- [ ] **GREEN.** В `D/{index,glossary,setup-referral-program,setup-affiliate-program,projects,participants,programs,qualifying-events,rewards,referrer-portal,partner-portal}.mdx` различить Workspace/Project/Program, participant/owner, регистрацию, утверждение и исполнение. Для `D/{b2b-saas,b2c-subscription,financial,ecommerce,education,newsletter}.mdx` — по местному сценарию с фактом, условием, получателем и ограничением; newsletter не рассылка. В `D/{fraud-prevention,contributing,sponsoring}.mdx` — фактические проверки, путь к исходнику и добровольный контакт, без пустых разделов и реквизитов оплаты. В `D/self-hosting/{index,docker}.mdx` дать локальные инструкции P02 (чистые профили, требования, секреты, готовность, остановка и восстановление), отдельные demo и private, без Redis/latest и ссылок на рабочие секреты. Эту страницу использует P09a Task 2. Остальные шесть прежних страниц — Task 2. `generateStaticParams` из источника, `notFound()` и реальный 404 на сервере статики; никакого SPA fallback. Индексировать только иллюстрируемые локальные docs, не blog и не частные руководства.
- [ ] **GREEN.** Строить sitemap после export по фактическим публичным страницам, нормализовать `/index.html`, `.html`, slash, убрать дубли, aliases, ошибки, `_next` и индексы поиска. Из того же origin — metadataBase и robots. Без валидного origin отсутствует публичное обещание canonical: в режиме локального просмотра `Disallow: /`, без абсолютных внешних URL; для явно включённой публикации невалидная настройка завершает сборку ошибкой.
- [ ] **Verify.** Повторить обе команды RED на чистых выходах для своего origin и локального режима; `node --test scripts/profiles.integration.test.mjs` отдельно в P02 → PASS, 0 внешних запросов и доступен каждый заявленный путь. Проверить обе темы Console, ширину 375 px и Tab.
- [ ] **Commit:** `feat(site): publish navigable local guides, examples and a truthful static index`.

### Task 2: Публиковать только проверяемые операции и примеры интеграции (S10–S14, S45)

**Files:**
- Modify: `W/{package.json,lib/source.ts}`, `T/generate-docs.mjs`, `D/{stripe,chargebee,lemonsqueezy,paddle,paypal,tango,partner-portal,setup-affiliate-program}.mdx`, `W/content/docs/api/{index,get-program-by-id,get-programs,get-participant-by-id,get-participants}.mdx`, `C/{feature-reward-types,feature-list-general,setup-steps,faq-general}.tsx`. Убрать старый `W/openapi.yaml`, если остался после P07.
- Create: `W/examples/merchant.mjs`, `T/api-profiles.test.mjs`. Test: `S/site.spec.ts`, `S/classic-embed.spec.ts`, `scripts/sdk-consumer.test.mjs`.

**Interfaces:** Consumes `apps/api/{openapi,classic-openapi,partner-openapi}.yaml` P07a Task 2. Produces `pnpm build:docs` с входом каталога `SITE_SPECS_DIR`, `/docs/api/{native,direct,partner}` и адресами операций внутри каждой группы. `W/examples/merchant.mjs` — исполняемый серверный пример для своего приложения: `recordSignup({origin,apiKey,projectId,externalId,handle,eventKey})` отправляет по нативному контракту U и возвращает `eventId`; в том же файле `recordClassicSignup({origin,apiKey,productId,userId,refcode})` по direct, не fallback. Аргументы передаёт сервер, не публичный HTML. Пример для расширения P09a Task 1.

- [ ] **RED.** `apiProfiles`: сопоставить все отрендеренные операции с тремя фактическими `/openapi` либо `/tracking/openapi` через gateway. Повторить для несовпавшего пути, method, auth, версии и подменённого `$ref` в копии входа. Пройти четыре старые страницы. `providerBoundary`: в Console заполнить анкету, перечитать выбор и доказать отсутствие попытки связи с провайдером; проверить предлагаемое действие из каждого руководства от пользователя с соответствующей ролью. В отдельном стенде запустить именно показанный серверный пример, повторить запрос, запросить событие и запись участника; с чужим ключом новых записей нет.

  ```ts
  assert.deepEqual(renderedOperations.sort(), servedOperations.sort());
  assert.equal(new URL(request.url).searchParams.has('api-key'), false);
  assert.equal(second.eventId, first.eventId); // повтор нативного факта с тем же ключом
  assert.deepEqual(providerRequests, []);
  ```

- [ ] **Run RED.** `pnpm -F @refref/api openapi:partner`; подготовить `$SPEC` из того же выпуска. `SITE_SPECS_DIR="$SPEC" pnpm --dir "$SITE" build && (cd "$SITE" && node --test scripts/api-profiles.test.mjs)`; затем `pnpm -F @refref/e2e exec playwright test sanity/tests/site.spec.ts --project=chromium -g 'apiProfiles|providerBoundary'` → единая проекция P07 не различает адреса и ограничения трёх контрактов. Проверки Console выполнять на тестовом профиле, не на демо с готовым пользователем.
- [ ] **GREEN.** Подготовить входы до изоляции W: скопировать только три публичные схемы и их согласованные контрольные суммы P07a; не читать монорепозиторий в build. Сверить хеши, генерировать во временный каталог, `await` до MDX и lint. Ошибка при отсутствии, повторном prefix, operation без описания auth, несовпадении проекции или ссылке на файл вне набора. Один `servers.url` на проекцию, без доступа к произвольной сети. На четырёх старых slugs дать соответствующие native-операции и прямой classic detail программы; явно сообщить об отсутствии остальных трёх в direct. Запрещены query key, интерактивная отправка с серверным секретом, слитые `major`/`minor` и неограниченный «Try it». После P09a регенерировать partner и перепроверять покрытие.
- [ ] **GREEN.** Пример строится по `apps/api/README.md:19–26`, `apps/acme/src/lib/refref-server.ts:115–145` и P07a. Валидировать origin один раз по разрешённому профилю; контролировать заголовок, таймаут, запрет redirect, код ответа и форму результата. Брать идентификатор из проверенной серверной сессии, передавать `handle` только при идентификации, `refcode` не авторизует доступ к профилю. Отображать проверенные фрагменты из этого же файла, не копировать значения тестов. Для каждой ранее заявленной интеграции дать работающий маршрут: где сохраняется только предпочтение, как **свой** сервер передаёт уже проверенный факт, как вручную фиксируют выплату и как продукт подтверждает grant. Показать выбор действующей программы/правил и отказ чужой роли; не добавлять обработку произвольных платёжных уведомлений, Connect, вывод денег или выдачу карт.
- [ ] **GREEN.** В FAQ отличить лицензию кода, инфраструктуру владельца, отдельную поставку Cloud и тестовые цены магазина. Убрать неподтверждённые истории роста и гарантии автоматических выплат. В `providerBoundary` потребовать, чтобы действия с главной и из карточки провайдера открывали выполнимую локальную инструкцию, а не оплату, OAuth или страницу удалённого сервиса. Вторая часть этой проверки — вход в портал P04 без роли продавца и отказ на его операциях управления.
- [ ] **Verify.** Повторить RED, `node --test scripts/sdk-consumer.test.mjs`, `pnpm -F @refref/e2e exec playwright test sanity/tests/classic-embed.spec.ts --project=chromium -g providerBoundary` → PASS. Старые URL полезны, каждая инструкция даёт описанный результат или конкретное ограничение, ключ не найден в out/журналах.
- [ ] **Commit:** `docs(api): publish origin-specific contracts and exercise real merchant examples`.

### Task 3: Безопасно обновлять снимок блога (S15–S17)

**Files:** Modify `W/{package.json,source.config.ts,lib/source.ts,.gitignore}`, `T/{fetch-content.mts,cleanup-content.mts,lint.mts,README.md}`, `H/blog/{page,[slug]/page}.tsx`. Create `T/content.test.mjs`. Test `S/site.spec.ts`.

**Interfaces:** Consumes проверенный отдельно от bucket JSON `{endpoint,bucket,region,objects:[{key,bytes,sha256}]}` и разрешение P02 на его digest до получения; `BLOG_PREFIX`, `BLOG_IMAGES_PREFIX` — непересекающиеся префиксы. Produces `pnpm fetch-content --manifest <path> [--dry-run]`, `pnpm refresh-content --manifest <path>`, `pnpm cleanup-content [--dry-run]`. Подготовленный снимок содержит `content/blogs` и `public/blog` с одной версией. Никакого S3 при обычном build.

- [ ] **RED.** Запустить на локальном S3-совместимом стенде с известным набором и ограниченным размером страницы `importSnapshot`, `preserveLastGood`: пустой набор, две страницы, несовпавший hash/размер, повтор ключа, подкаталог с таким же basename, `..`, symlink, чужой origin, ошибка второй страницы или тела. В dry-run дать реальные ключи манифеста без credentials. В `blogSnapshot` — пустой `/blog`, затем три одобренных MDX с датой/приоритетом, валидными локальными медиа и одной датой в имени. Неверный якорь в отдельной копии должен сломать lint.

  ```js
  assert.deepEqual(dryRun.requests, []);
  assert.notEqual(failedRefresh.exitCode, 0);
  assert.equal(await digestPublishedTree(), previousDigest);
  assert.deepEqual(titles, ['Приоритет', 'Новая', 'Архив']);
  ```

- [ ] **Run RED.** `(cd "$SITE" && node --test scripts/content.test.mjs)` и `pnpm -F @refref/e2e exec playwright test sanity/tests/site.spec.ts --project=chromium -g blogSnapshot` → прежняя очистка или коллизия оставляет частичный каталог либо lint не видит `content/blogs`.
- [ ] **GREEN.** Проверить одобренный manifest и endpoint **до** чтения credentials; только явно переданные read-only ключи для этой задачи, без provider chain, IMDS, Infisical, автоперехода и внешних адресов по умолчанию. Существующий SDK: ListObjectsV2 до последнего continuation token обоих префиксов, точное равенство множеств, GetObject только разрешённых ключей. Два плоских каталога: один безопасный slug `.mdx` и локальные растровые изображения; отбраковать всё неоднозначное, не сплющивать пути. Ограничения политики на число, сумму и размер объекта до запроса и при чтении потока, проверить тип и хеш. Никакого запуска загруженного MDX до отдельного ревью этих же байтов. В обычной сборке проверять разрешённый digest повторно. Никакого `--skip-errors`.
- [ ] **GREEN.** Подготовить новую **отдельную копию** W без секретов, разместить в ней проверенные материалы, затем офлайн lint, build, проверка всех ссылок и только после успеха атомарная замена указателя на готовый `out` на том же томе. Refresh не вызывает cleanup предыдущего снимка. Предыдущий остаётся доступен для rollback; cleanup трогает только неактивный каталог со своей меткой, не трогает авторские файлы, чужой каталог и активный выпуск. Dry-run печатает только проверяемый список и размеры. Показывать настоящие пустое состояние, author, дату UTC, обложку, priority ↓, date ↓, slug для ничьей, MDX, metadata, TOC и Back. Один slug — один URL, не принимать некорректную дату. Исправить оба пути в lint. Для пустой коллекции не генерировать фиктивный пост или wildcard SPA.
- [ ] **Verify.** Повторить RED, `pnpm --dir "$SITE" lint && pnpm --dir "$SITE" build`, `node --test` для `T/export.test.mjs` из каталога `$SITE` → PASS без обращения к хранилищу. Разрешённый оператором внешний импорт — отдельный запуск с его манифестом и отчётом «ожидалось/получено/проверено/опубликовано» по хешам; если таких входов нет, явно зафиксировать «архив не предоставлен», без объявления публикации чужих статей.
- [ ] **Commit:** `feat(site): stage verified blog snapshots without destroying the last export`.

### Task 4: Разделить обращение и подписки, проверять подтверждение (S18–S19)

**Files:** Modify `C/{contact,subscription-form,footer,changelog}.tsx`, `H/{contact/page,blog/page}.tsx`, `W/{README.md,app/layout.tsx}`. Create `H/privacy/page.tsx`, `W/lib/forms.ts`. Test `S/site.spec.ts`, Create `E/sanity/fixtures/form-receiver.ts`.

**Interfaces:** Consumes независимые опциональные `SITE_CONTACT_URL`, `SITE_SUBSCRIBE_URL` из согласованной конфигурации W, локальные условия обработки и сведения о получателе. Produces JSON POST `{form_name:'contact_form',firstname,lastname,email,message,terms:true}` или `{form_name:'blog_subscription'|'footer_subscription'|'changelog_subscription',email,terms:true}`. Приёмник владельца проверяет разрешённые поля, длину, согласие и Origin, сохраняет принятый запрос и только тогда возвращает `2xx {accepted:true}`. Это не подтверждение чтения или рассылки.

- [ ] **RED.** `contactReceipt`, `subscriptionSources`: четыре конфигурации, включая только одну из двух форм. Включить `?submission=true&form_type=subscribe`, JS off, Enter до hydration, двойной submit, отказ privacy, CORS/preflight, HTTP 307, 400, 503, невалидный ответ и timeout. Принять каждую разрешённую форму локальным HTTP-обработчиком, прочитать сохранённое тело, сравнить отдельные статусы footer/blog/changelog. Кнопка не отправляет обращение вместе с подпиской.

  ```ts
  expect(saved.map(x => x.form_name)).toEqual(['blog_subscription']);
  await expect(blog.getByRole('status')).toHaveText('Заявка принята');
  await expect(footer.getByText('Заявка принята')).toHaveCount(0);
  expect([...visitedUrls, ...logs].join(' ')).not.toContain('private%40example.test');
  expect(redirectTargetRequests).toEqual([]);
  ```

- [ ] **Run RED.** `pnpm -F @refref/e2e exec playwright test sanity/tests/site.spec.ts --project=chromium -g 'contactReceipt|subscriptionSources'` → в базовом opt-in отсутствует отдельная изоляция форм/строгая проверка ответа или отправка работает до принятия условий.
- [ ] **GREEN.** До разрешения получателя и действующей местной privacy-инструкции не рендерить поля, только состояние недоступности; неизвестная настройка блокирует публикацию. Проверять HTTPS, разрешённый точный получатель, запрет userinfo/query/hash, и локальный тестовый адрес только для P02. Никакого URL из query. В static HTML не оставлять активный GET/submit до загрузки обработчика. Проверить first/last/email/message, поставить явный отдельный checkbox согласия, `aria-live` с результатом каждой формы. В `W/lib/forms.ts` отправлять один ограниченный по времени JSON POST без cookie, referrer, `_redirect` и разрешения redirect. При отказе сохранить значения в открытой форме для ручного повтора, не писать их в storage, URL, исключения и логи. Не считать preflight приемом и не повторять автоматически при неопределённом исходе. Документировать контракт CORS, подтверждения и отзыва согласия без встроенного внешнего адреса.
- [ ] **Verify.** Пересобрать варианты W и повторить RED, в том числе с отключённым JavaScript; сравнить исходную и percent-encoded метку во всех URL и журналах. Для каждого реально выбранного адреса до допуска отправить только согласованное тестовое сообщение и сверить одну квитанцию у получателя. Нет получателя — оставить выключенным; ни на одном этапе не рассылать почту клиентам.
- [ ] **Commit:** `fix(site): isolate opt-in forms and require the receiver to confirm each submission`.

### Task 5: Исключить покупки незавершённой регистрации и проверить повторы ACME (S20–S26, S45–S46)

**Files:** Modify `A/app/{dashboard,signup,login,purchase}/page.tsx`, `J/{login,signup,me,purchase,refref/token}/route.ts`, `A/lib/{refref-server,state}.ts`, `apps/acme/README.md`, `scripts/profiles.integration.test.mjs`. Test `J/{json-body.test,signup/route.test}.ts`, `A/lib/{refref-server,refref-browser}.test.ts`, `S/acme.spec.ts`.

**Interfaces:** Consumes demo-only env U `REFREF_{PROJECT_ID,PROGRAM_ID,API_KEY,CLIENT_SECRET,API_URL}` и публичные URL API/Assets. Produces в `refref-server.ts` одну проверку `isRegisteredHere(user: User): boolean` по `user.refref?.projectId` и проверенной настройке; POST `/api/signup` завершает или возобновляет регистрацию, но не открывает сессию до приёма события. Сохранить `planId,requestId`, исходные статусы U 400/401/409/503 и ID участника; незавершённый вход с правильным паролем → 409 с возвратом к регистрации.

- [ ] **RED.** `storeSession`: `/` → `/signup`, прямые login, dashboard и purchase без сессии; остановить приём signup после создания пользователя, попробовать login и покупку, повторить signup с чужим и правильным паролем. Успешный пользователь, duplicate, 24 ч, logout, повтор cookie, второй пользователь в том же tab, Back и повторное открытие Widget. `demoReset`: в одном процессе POST старым configure/reset с подложными cookies, затем новый одноразовый процесс с другой программой, без повторного использования cookie, пароля и данных сервера. `planPrices` выбирает ровно 9.99/29.99/99.99, отклоняет 29.991 и тело с подставленной суммой. `retryIntake`: принять signup, прервать ответ либо получение paid-history, повторить с тем же идентификатором, параллельный повтор, иная программа, новый UUID, тот же UUID с иным планом.

  ```ts
  for (const response of [unknownEmail, wrongPassword]) {
    expect(response.status).toBe(401);
    expect(response.headers.get('set-cookie')).toBeNull();
  }
  expect(await currentUserAfterDuplicateAndLogin()).toEqual(originalUser);
  expect(incompleteLogin.status).toBe(409);
  expect(incompleteLogin.headers.get('set-cookie')).toBeNull();
  expect(await oldSession.get('/api/me').then(r => r.status())).toBe(401);
  expect(paidHistory.map(row => row.paidAmountMinor)).toEqual(['2999', '2999']);
  expect(new Set(invoices.map(row => row.id)).size).toBe(2);
  ```

- [ ] **Run RED.** `pnpm -F @refref/acme test:run src/app/api/signup/route.test.ts src/app/api/json-body.test.ts src/lib/refref-server.test.ts src/lib/refref-browser.test.ts`, `pnpm -F @refref/e2e exec playwright test sanity/tests/acme.spec.ts --project=chromium -g 'storeSession|planPrices|retryIntake'`, `node --test --test-name-pattern=demoReset scripts/profiles.integration.test.mjs` → U login выдаёт session для созданного, но ещё не зарегистрированного в RefRef пользователя; у purchase нет этой проверки.
- [ ] **GREEN.** Сохранить ограниченную модель U «один процесс, только синтетические данные», не выпускать её в private. Вызывать проверку после аутентификации для нового сеанса и использования сохранённого (`me`, token, purchase), не менять анонимный 401 и отказ неверного пароля; ошибку незавершённого signup обрабатывать отдельно от дубликата. При повторе тем же владельцем использовать исходные ID, timestamp и handle. При сбое capture регистрация без ложной связи. Не сообщать об успехе до завершения факта/истории. Не логировать сырую ошибку или тело. Не вводить повторную клиентскую отправку событий в `refref-events.ts`.
- [ ] **GREEN.** Оставить очередь U и цену с сервера; при неизвестном результате повтор **того же** запроса из страницы до подтверждения, блокировать параллельный клик. Не утверждать сохранность памяти после перезапуска. У выхода удалить сессию на сервере, сбросить зависимый UI; при смене пользователя исключить ранее смонтированную очередь Widget и её запоздалый `getToken` полной заменой документа на границе сеанса, не реинициализировать виджет поверх прежнего. Новый setup — только в конфигурации нового процесса, не в HTTP и не в cookie. В тесте сравнить projectId, programId, собственный `sub`, срок и scope JWT после refresh, но не сохранить токен в доказательствах.
- [ ] **Verify.** Повторить три RED на свежем demo → PASS. Проверить БД через чтение реальных фактов: 1 subscription.started, 2 разных invoice одной подписки и подтверждение полного периода с создания, ни одной дополнительной покупки после запрещённого запроса; 0 контактов в native payload. Сопоставить результаты с `pnpm demo:check` на собственном чистом demo.
- [ ] **Commit:** `fix(acme): bind store sessions and retries to completed local registration`.

### Task 6: Проверить настоящую доставку и отзыв storage_mb (S27–S28)

**Files:** Modify `A/app/refref/webhook/{route,route.test}.ts`, `A/lib/{refref-webhook,storage}.ts`, `apps/acme/README.md`, `docker-compose.yml` (только окружение demo ACME), `S/acme.spec.ts`, `scripts/runtime.integration.test.mjs`. Test также `R/test/custom-rewards.integration.test.ts`.

**Interfaces:** Consumes `REFREF_WEBHOOK_SECRET` отдельного endpoint **только** в demo-процессе, `REFREF_PROJECT_ID`, Standard Webhooks и `on_delivery` U. Produces сохранённые коды 503/401/400/202/204/404/502 и 403 для валидно подписанного reward чужого проекта. Секрет необязателен. Только уже разрешённая в P02 пара отправитель → `http://acme:3003/refref/webhook`, запрет сети для остальных и `private` не ослаблять.

- [ ] **RED.** `deliveryRoundTrip`: создать отдельный тестовый проект, правило custom 500 `storage_mb` индивидуальному получателю, endpoint для earned/voided с `on_delivery` через API/Console, передать его секрет серверу и пересоздать **только ACME до первого signup**. Не считать default cash seed правилом storage. Проверить нет секрета, испорченное тело после подписи, ±300 и ±301 с, две подписи ротации, битый JSON, согласованный и чужой projectId на обоих уровнях, неизвестный user, group, cash и повтор delivery. `voidRetry`: временно запретить ответ на revocation, пропустить retry через настоящий worker, повторить void и поздний earned, включая void до первого earned.

  ```ts
  expect(wrongProject.status).toBe(403);
  expect(await readStorage(beneficiary)).toBe(500);
  expect(await readFulfillments(grantId)).toHaveLength(1);
  expect(await readFulfillments(ackOnlyId)).toHaveLength(0);
  expect(await readStorageAfterRevocation(beneficiary)).toBe(0);
  ```

- [ ] **Run RED.** `pnpm -F @refref/acme test:run src/app/refref/webhook/route.test.ts`, `pnpm -F @refref/e2e exec playwright test sanity/tests/acme.spec.ts --project=chromium -g 'deliveryRoundTrip|voidRetry'` → U не проверяет projectId полученного reward, в стандартной конфигурации нет секрета и реального storage-правила. Не принимать unit с подменённым revoke за проверку сети.
- [ ] **GREEN.** Пробросить опциональный секрет только в окружение ACME через механизм P02. Проверять подпись **исходных** байтов до разбора. Для earned/voided проверить форму обязательных полей, принадлежность конверта и reward настроенному проекту, соответствие подписанному event ID и корректную положительную величину custom; недопустимое тело не подтверждать как 204. Остальные event types принимать по прежнему контракту U. Для отсутствующего user 404, прочие неприменимые бонусы 202, известный grant idempotent. Void сначала помечает ID закрытым для будущих выдач; при ранее принятом бонусе подтвердить серверный `/v1/rewards/{id}/revocation` до локального вычитания; без подтверждения 502, повтор по тому же ID. Не снимать с другого пользователя и не менять баланс дважды.
- [ ] **Verify.** Повторить оба RED, `pnpm -F @refref/referral test:db test/custom-rewards.integration.test.ts`, `node --test scripts/runtime.integration.test.mjs` → PASS. Сверить attempt status, 202 без выдачи, 204 и ровно один grant в ledger, состояние void/revocation и значение Dashboard после reload. После перезапуска память ACME не восстанавливает историю — это ограничение явно указать, без обещания производственного исполнения.
- [ ] **Commit:** `fix(acme): scope webhook effects and verify grants through the delivery worker`.

### Task 7: Вернуть строгие проверки B и F с двух браузеров (S29–S35)

**Files:** Modify `E/playwright.config.ts`, `S/{acme,core-journey,classic-embed}.spec.ts`, `scripts/{profiles.integration.test,demo-check}.mjs` (сохранить CLI HTTP). Create `E/sanity/fixtures/journey.ts`, `S/journey-guard.spec.ts`. Test файлы spec и `scripts/profiles.integration.test.mjs`.

**Interfaces:** Consumes только runtime descriptor P02, setup P07 и merchant P07a. Produces `requireJourney(profile:'demo'|'private'):Promise<void>` до первой записи; использовать один fixture проверки принадлежности стенда и готовности. `private` здесь изолированный тестовый профиль, не действующая установка. Не давать браузеру DSN или секрет интеграции.

- [ ] **RED.** `journeyGuard`: чужой DSN с `test` в пути, неверный host/порт, старая схема, ответ HTML вместо API, недоступные Assets; в каждом отказ до создания пользователя. `nativeJourney` и `classicJourney`: выбрать вторую программу/проект, у контрольного проекта совпадают названия и другая сумма. Проверки не должны проходить на подменённой строке, странице Rewards без данных или другом коде своего же hostname.

  ```ts
  expect(await dialog.evaluate(el => el.getRootNode() instanceof ShadowRoot)).toBe(true);
  expect(new URL(copiedLink).href).toBe(expectedProgramLink.href);
  expect(await readReferral({ referrerId, refereeId, programId })).toMatchObject({ signupEventId });
  await expect(rewardRow).toContainText(formattedNet);
  expect(await otherProjectRows()).toEqual([]);
  ```

- [ ] **Run RED.** `pnpm -F @refref/e2e exec playwright test sanity/tests/journey-guard.spec.ts sanity/tests/core-journey.spec.ts sanity/tests/classic-embed.spec.ts --project=chromium -g 'journeyGuard|classicJourney'`; отдельно на demo `pnpm -F @refref/e2e exec playwright test sanity/tests/acme.spec.ts --project=chromium -g nativeJourney`. Искать реальные пробелы: мастер не пройден при пропуске целей, штатная проверка API не обнаруживает неверный фильтр или чужой reward на экране.
- [ ] **GREEN.** До Playwright поднять только свои службы через P02. Проверить идентичность одноразовой БД и профиль, migrator, SELECT по созданной схеме и видимость подтверждённого fixture **без** SQL-записи или поиска по суффиксу email. Проверить реальные статусы Auth, Console, core, API, Refer, Assets, worker по обработке своего события и, только для demo, ACME; не считать `false` в `healthy` успехом. В `finally` закрыть принадлежащие runner соединения/контексты и стенд. Не использовать `cleanup-ports.sh`, `kill -9`, `test:prod` или глобальный reset.
- [ ] **GREEN.** `classicJourney` — одна связанная история: без заранее созданного продавца пройти signup и проверку письма P04, мастер с UseCase, app type, предпочтением и Back, смену Workspace/Live/Sandbox, создание classic с **разрешённым** режимом auto signup и конкретным правилом для покупок, брендинг и сохранение. У admin сверить product/client/program с выбранной установкой, проверить разрешённое раскрытие P07 Task 4b по результату подписи на сервере магазина, member не может. При первичном init получить ссылку именно своей программы. Второй чистый context переходит по скопированному адресу, регистрируется в этом магазине, получает один auto signup даже после повторного init. Для покупки использовать разрешённый серверный direct-вызов P07a с собственным orderId **один раз**, не выдавать старый alert ACME за факт. Другой режим serverTracking — только явный signup. При отключённом classic-origin проверять путь F, при отдельно включённом direct — корень B (`/<code>`), также vanity, полный набор параметров без PII и правильную landing page.
- [ ] **GREEN.** `nativeJourney` — ACME U, покупатель отдельно от рекомендателя, ссылка в открытом shadow, реальный переход, capture, идентификация и покупка Pro без ручной установки cookie или запроса capture тестовым кодом. Сопоставить с HTTP-контролем независимо, не использовать его для наполнения этих же строк. В обоих сценариях войти в Console, открыть соответствующие каталог участников, Activity/Events, Referrals и Rewards через UI. По ID сверить обе стороны, точный signup, связь, purchase и получателя, правило, валюту и net с API. Для U — 600 minor USD и факт у referrer в Widget. Для classic — результат своего сохранённого правила, не U. Не искать `reward`, знак валюты или любой email в body. Проверить второй проект, расположение и доступные действия после Back/reload. В U не отправлять email ради старого селектора F.
- [ ] **Verify.** Повторить RED на обоих профилях, `node --test scripts/profiles.integration.test.mjs`, отдельно `pnpm demo:check` на другом чистом demo → PASS. В отчёте различить browser и HTTP и указать измеренные результаты для S30, S32–S35, включая отказы.
- [ ] **Commit:** `test(journey): prove referrals, enrollment and reward rows across isolated browser sessions`.

### Task 8: Сохранить смысл общих компонентов в актуальном UI (S36–S39)

**Files:** Modify `V/components/partner/{directory,activity,rewards}.tsx`, `I/ui/timeline.tsx`, `S/core-journey.spec.ts`. Create `V/shared-ui.test.tsx`. Test также `V/project-pages.test.tsx`, `S/classic-embed.spec.ts`.

**Interfaces:** Consumes DataGrid, `useColumnVisibility`, контракт фильтров/первой сортировки P07 Task 5, `TimelineDate` U как образец. Produces `TimelineIndicator(props:useRender.ComponentProps<'div'>)` с `render={<button .../>}` без дополнительной обёртки, по умолчанию прежний div. Не возвращать неиспользуемые пути Radix/F и пустой asChild. Проверить всех потребителей перед заменой; в случае вызова перевести на `render` в той же задаче.

- [ ] **RED.** `mountedFilters`: именно действующие три таблицы P07, 251 запись, два совпадения вне первой страницы, выбрать столбцы и первичную сортировку, временно скрыть и вернуть фильтруемое поле, Delete в редакторе и на фокусируемом элементе, затем сменить права и проект. Проверить Tab/Escape, Back, reload, отказ localStorage, 375 px и обе темы. `indicatorSlot`: в тесте с `// @vitest-environment jsdom` вывести компонент через реальный React root, передав ref ребёнка, id, aria-hidden=false, aria-label, два класса и обработчика, повторить с обычным div.

  ```tsx
  expect(host.firstElementChild).toBe(childRef.current);
  expect(childRef.current?.dataset.slot).toBe('timeline-indicator');
  expect(clicks).toEqual(['child', 'indicator']);
  await expect(filterTrigger).toBeFocused();
  expect(new URL(page.url()).search).not.toContain('Ada');
  ```

- [ ] **Run RED.** `pnpm -F @refref/webapp test:run src/shared-ui.test.tsx` и `pnpm -F @refref/e2e exec playwright test sanity/tests/core-journey.spec.ts --project=chromium -g mountedFilters` → лишний div U и потеря значения/фокуса в смонтированном потребителе, а не отсутствие имён импортов.
- [ ] **GREEN.** Применить имеющиеся `useRender` и `mergeProps`, сохранить стили, ref, семантику `data-slot` и ARIA, отметить локальное отличие по `packages/ui/README.md`. Не добавлять Vitest runner в UI. В общих контролах P07 ограничить сортировку поддерживаемым полем и направлением, показать текущую, менять её и сбрасывать через клавиатуру. Видимость столбцов — через существующий hook с разделением каталогов. Скрытие необязательной колонки не удаляет фильтр и не вызывает неявную запись URL; активное ограничение видно в сводке с явным снятием. Обрабатывать Delete/Backspace только на самом элементе, переносить фокус на управляющую кнопку, не перехватывать редактирование. Все hooks без условного пропуска. При потере прав, scope или logout отменить запросы и очистить закрытые данные и критерии, личные значения никогда не сериализовать. Для диапазонов дат сохранить проверку P07 Task 5b, не портировать второй календарь.
- [ ] **Verify.** Повторить RED, `pnpm -F @refref/webapp test:run src/project-pages.test.tsx`, P07a Task 4 `classic-embed.spec.ts` → PASS. Порядок и фильтрация подтверждены содержимым и запросом следующей страницы, CSS сайта не проникает в Widget, Console и Auth сохраняют локальные шрифты.
- [ ] **Commit:** `fix(ui): preserve composition, filter editing and focus in mounted tables`.

### Task 9: Проверить используемые контракты utils, не возрождать лишние экспорты (S40–S43)

**Files:** Modify `R/src/partner/{membership,portal,embed}.ts`, `packages/api-contracts/src/partner/portal.ts`, `R/test/partner-portal.integration.test.ts`, `apps/api/test/{request-limits.db,error-log}.test.ts`; Create `R/src/partner/{codes,codes.test}.ts` только как единое место фактических classic-вызовов P03/P04/P07, перенести туда существующее, не дублировать. При необходимости для переноса уже проверенного словаря F — `R/package.json`, `pnpm-lock.yaml` по P02. Test также `R/test/partner-classic.integration.test.ts`.

**Interfaces:** Consumes нормализация и арбитраж `code_key` P03, предложение, проверка и join P04, настройки classic P07. Produces `suggestCode():string|null` внутри сервиса, общую проверку новой classic-строки и архивную диагностику F без изменения `@refref/utils` API. Проверку формата прежней vanity из F держать в тесте чтения исторических ссылок, не как условие разрешения адреса. `app.register(coredbPlugin, {db})`, `registerRequestLimits` и `errorsPlugin` U остаются у реальных Fastify-потребителей.

- [ ] **RED.** `legacyCodes`: покрыть F `packages/utils/src/refcode.test.ts` по наблюдаемому результату у реальных потребителей. Одинаковая запрещённая строка для попыток генерации, свободный кандидат после четырёх неудачных, конкуренты и чужой `code_key`, пользовательские 2/3/32/33, вход 64/65, пробелы, смешанный регистр, `health`, `Kaa`, текст из фильтра F. Архивные vanity `John-Doe`, 3/50/51, исходная ссылка с дефисом и 10-позиционный конфликт формы с U. `sharedPool`: захватить два Fastify с одним заимствованным пулом из текущего теста лимитов, закрыть первый, вторым выполнить валидный запрос с чтением данных и проверку 429, закрыть второй и только тогда пул его владельцем. Отдельно запустить экземпляр, сам владеющий соединением, проверить освобождение через `pg_stat_activity` точного тестового подключения.

  ```ts
  expect(suggestion).toMatch(/^[23456789abcdefghjkmnpqrstuvwxyz]{7}$/);
  expect(exhausted).toBeNull();
  expect(await countInsertedForRejectedInput()).toBe(0);
  expect(nativeCode).toMatch(/^[a-z0-9]{10}$/);
  expect(limited.statusCode).toBe(429);
  expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
  ```

- [ ] **Run RED.** `pnpm -F @refref/referral test:run src/partner/codes.test.ts`, `pnpm -F @refref/referral test:db test/partner-portal.integration.test.ts test/partner-classic.integration.test.ts`, `pnpm -F @refref/api test:db test/request-limits.db.test.ts` → проверить отличие генерации старых предложений от общего формата U, исчерпание и конфликт, не требовать отказа у уже исправной защиты U.
- [ ] **GREEN.** Для автоматического classic-кандидата использовать алфавит F и `node:crypto.randomInt`, отбраковывать запрещённые слова тем же проверенным фильтром, максимум пять проверок текста; чистую функцию отбора тестировать на фиксированной последовательности кандидатов. При исчерпании не сохранять запрещённый код: в предложении дать ручной ввод, при обязательной генерации завершить операцию явным отказом без частичной записи. Для выбранного текста одна проверка P04 **до lowercase**, одинаковая в availability, join и создании; не заменять введённое автокодом. Проверку занятости завершать в транзакции P03. Существующие код/ссылку читать по историческому ключу и разрешениям, не переносить ограничения нового ввода задним числом; новый native slug и код строго по U.
- [ ] **GREEN.** Не добавлять повторное закрытие пула или неработающий hook F. В упражнениях Fastify использовать действующий лимит P02, обезличенную диагностику при ошибке соединения и отказе, сохранить коды ответа и `Retry-After`. Не импортировать прежние Global-алиасы, логгер F или UI из utils.
- [ ] **Verify.** Повторить RED, `pnpm -F @refref/api test:run test/error-log.test.ts`, `pnpm -F @refref/core test:db test/partner.db.test.ts` → PASS. Подтвердить разрешение старой vanity через `threeOrigins` P07a, отсутствие коллизий, попадания запретного текста в новую запись, маркеров и SQL в журнале, зависших клиентских соединений.
- [ ] **Commit:** `fix(partner): share classic code policy and verify pool ownership at real consumers`.

### Task 10: Дать доступ к соответствующим исходникам и проверить состав публикации (S44)

**Files:** Modify `W/{README.md,app/layout.config.tsx}`, `C/footer.tsx`, `V/routes/_app/$workspaceId/_shell.tsx`, `apps/acme/src/app/layout.tsx`, `apps/auth/src/main.tsx`, `packages/ui/README.md`, `scripts/port-map.mjs`, `scripts/port-map.test.mjs`, `S/{site,core-journey,acme}.spec.ts`. Create `scripts/source-offer.test.mjs` и `THIRD_PARTY_NOTICES` для реально поставляемых материалов. Сохранить `LICENSE` и `packages/refref-better-auth/LICENSE` без перелицензирования.

**Interfaces:** Consumes утверждённые P01 реестр/хеши поставки, проверенные тексты лицензий и локальный URL комплекта соответствующей версии, предоставленный оператором. Produces видимое действие «Исходный код и лицензии» в каждом доступном сетевом интерфейсе, независимо от включения W и выбора бейджа; встраиваемую поверхность проверить совместно с P07a Task 6, не переопределять бренд-политику. Публикация изменённой сетевой версии допускается только при проверенном комплекте. Не вводить проверку платного ключа или сетевой зависимости при старте.

- [ ] **RED.** `sourceOffer`: открыть без аккаунта из Auth и W, из Console и отдельно из ACME, с отключёнными сайтом, community и бейджем; проверить фактически скачанный по ссылке архив, а не `href`. Подменить digest, пропустить используемый `.woff2` notice, убрать изменение сборки, вложить тестовый `.env` или подставить общую ссылку на исходный upstream.

  ```js
  assert.equal(sha256(downloaded), approvedSourceDigest);
  assert.deepEqual(missingLicensedAssets, []);
  assert.deepEqual(unapprovedArchiveEntries, []);
  assert.notEqual(mismatchedRelease.exitCode, 0);
  ```

- [ ] **Run RED.** `node --test scripts/source-offer.test.mjs scripts/port-map.test.mjs` и `pnpm -F @refref/e2e exec playwright test sanity/tests/site.spec.ts --project=chromium -g sourceOffer` → ссылка на внешнюю главную репозитория не даёт именно изменённую поставку, комментарий OFL не закрывает проверку каждого файла.
- [ ] **GREEN.** Согласовать с правообладателями точный перечень файлов сайта, логотипов, статей и медиа, локальных шрифтов, адаптаций Base UI/ReUI/Better Auth UI, включённых зависимостей и отдельных SDK. Сопоставить каждому использованному материалу источник, версию, разрешение и требуемые уведомления, сохранить изменения локальных компонентов по правилам U. Не объявлять весь продукт MIT. При неясном происхождении не публиковать соответствующий материал; отсутствие обязательного разрешения блокирует выпуск. Учитывать `LICENSE:540–550` и проверку P10, не приравнивать бренд к доступу к коду.
- [ ] **GREEN.** Дать видимую прямую ссылку на распространяемый оператором локально проверенный комплект изменённого сервиса этой редакции, включая применимые исходники, изменения сборки, lock, инструкции, уведомления и лицензии. Отделить его от сайта и независимых систем H/M. Реестр строить по согласованному списку и фактическим хешам, не архивировать рабочую директорию, конфигурацию развертывания с секретами, пользовательские данные и закрытые отчёты. Сетевой пользователь получает исходники без входа в административный кабинет. Проверка перед предоставлением доступа, не телефонный звонок на внешний сервер при запуске.
- [ ] **Verify.** Повторить RED и `pnpm -F @refref/e2e exec playwright test sanity/tests/core-journey.spec.ts --project=chromium -g sourceOffer`, отдельно на demo `pnpm -F @refref/e2e exec playwright test sanity/tests/acme.spec.ts --project=chromium -g sourceOffer`. Проверить извлечение и воспроизводимость по P02. Для P10 Task 1 сохранить согласованные хеши и результаты S01–S46, не секреты. Независимую проверку нового кандидата проводить заново после смены кода или состава поставки.
- [ ] **Commit:** `chore(release): verify source access and notices independently of site and branding`.

**Приёмка.** S01–S46 сопоставлены с результатами проверок, включая контрольные отсутствия. В чистой сборке из источников разрешённые документы, контакт, поиск и соответствующие исходники доступны без RefRef Cloud. Покупка ACME и событие widget проверены раздельно, повтор не даёт вторую награду. Неустановленное происхождение или отсутствие согласованного права на материал блокирует его публикацию; это не равнозначно восстановлению утраченного содержимого. Обязательные для выбранной поставки материалы без разрешения блокируют выпуск.

**Откат.** Остановить новую публикацию и приём новых заявок; сохранить законно принятые заявки, состояние отправки и журнал идемпотентности. Вернуть предыдущую проверенную сборку, маршрутизацию и индекс одним комплектом. Не включать старый внешний GET с данными формы, cookies с секретом или трекеры. Удалять только выделенные данные demo. Доступ к соответствующим исходникам и уведомлениям поддерживать для каждой фактически обслуживаемой версии. Повторить `site.spec.ts`, `sourceOffer` и проверки рабочего private без сайта.
