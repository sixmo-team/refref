# P06 — Денежные обязательства, возвраты и вывод Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Сохранить суммы, отдельное одобрение и частичный вывод F, добавить согласованные корректировки, не меняя выдачу наград U.

**Architecture:** У U оставить `rewardLedger`, adjustments, fulfillment, void и webhook. По partner-комиссии хранить одну исходную сумму и неизменяемые движения, одно текущее решение с аудитом; агрегировать заявки ровно как F. Перевод исполняется вне RefRef, POST оператора только доказывает совершённое действие.

**Tech Stack:** PostgreSQL 16, Drizzle, bigint, Effect, Fastify, Zod, TanStack, Vitest.

**Spec:** [единый проект](../specs/2026-12-26-refref-union-design.md) · после [P05](2026-12-26-refref-05-checkout.md) · [матрица](../reports/2026-12-26-refref-matrix.md) W01–11, P13a–15a, H04 · [контроль B/F/U](../reports/2026-12-26-refref-selfhost.md) D20–D25.

## Global Constraints

- **SKIPPED для локальной работы (P02.1 и внешние условия).** Согласования боевых тарифов, банк и стенд выплат не нужны для локального расчёта на синтетических фактах. Реальные выплаты не исполнять. [Рабочая ветка и порядок проверок](../specs/2026-12-26-refref-union-design.md#локальная-разработка).

- [P01](2026-12-26-refref-01-lineage.md) — управление изменениями. `R=packages/referral`, `D=packages/coredb`, `C=packages/api-contracts`, `K=apps/core`, `A=apps/api`, `W=apps/webapp/src`. `PP=R/src/partner`. Пересборка изменённых shared entrypoints как в P05. Стенд с разными Workspace, Live/Sandbox, двумя владельцами и двумя операторами, без реальных реквизитов и переводов.
- Переносимый контракт F — `D/src/payouts.ts:14–588`, `apps/webapp/src/server/api/routers/{payouts,rewards,participant-portal}.ts`, `D/drizzle/0004_first_payment_and_payout.sql`. U — `R/src/{ledger,adjustments,fulfillment,delivery,webhooks}.ts`. У F нет индивидуального распределения заявки по кодам. Не создавать его задним числом. Любое новое взыскание/освобождение перед выпуском требует решения владельца о договоре и законе.
- Не меняется право на доступ H. Факт банковского возврата не зависит от достаточности баланса партнёра; долг — не разрешение на дебет его карты. Не подменять отсутствие подтверждения таймером, кнопкой или 2xx.

## Review Focus

1. Одно техническое и одно экономическое подтверждение одного обязательства (Task 1).
2. Одновременная смена approval и заявка на последний остаток в двух валютах; ручная выдача скидки тому же владельцу, но не вывод cash в обход заявки (Tasks 2, 2a).
3. Claim после рестарта, чужой исполнитель, повтор внешней ссылки и неизвестный исход (Task 3).
4. Refund до покупки, две части, восстановление и долг после выплаты (Task 4).
5. Утечка реквизитов или удвоение выручки в UI по кодам (Task 5).

---

Карта: D отвечает за долговечные инварианты, `PP/settlement.ts` за wallet и решения, `PP/payouts.ts` за заявки, `PP/adjustments.ts` за денежные дельты; UI и транспорт не выполняют собственных расчётов.

### Task 1: Установить ограничители журнала и состояний

**Files:** Create `D/partner-drizzle/0004_settlement.sql`, `D/partner-drizzle/meta/0004_snapshot.json`, `D/test/partner-settlement.integration.test.ts`; Modify `D/src/partner-schema.ts`, `D/partner-drizzle/meta/_journal.json`, `D/scripts/migrate.mjs`. Test also `R/test/{adjustments,custom-rewards}.integration.test.ts`.

**Interfaces:** Consumes P03 `commission,owner`, P05 `purchase,application`; Produces `partner.commission_decision`, `payout`, `payout_action`, `adjustment`, `commission_delta` и защищённую проекцию `commission_net` с `original_minor,adjusted_minor,net_minor,status,disbursed_at`.

- [ ] RED `noCrossSettlement`: через postgres-js под runtime ролью запретить изменение snapshot, beneficiary, currency, terminal audit, повтор operation/reference и привязку к чужому проекту. `await expect(changeCompleted()).rejects.toMatchObject({code:'23514'}); expect(await countNativeFulfillmentsForPartner()).toBe(0)`; проверить оба направления, не только FK.
- [ ] `pnpm -F @refref/coredb test:db test/partner-settlement.integration.test.ts` → отсутствуют инварианты P06.
- [ ] Генерация D по P03 с проверенным SQL guards в **той же новой** миграции до первого применения. FK включают project, beneficiary и currency; amounts bigint, сумма через numeric/bigint, payout positive, immutable recipient и request facts. Решение комиссии append-only с последовательностью под блокировкой, отсутствие решения означает исходный статус. `commission_delta` unique `(project,commission,adjustment)`. `payout_action` хранит неизменяемую историю попыток и доказательства, условные CHECK обязательных полей для requested/processing/completed/rejected, запрет переписать терминал. UNIQUE `(project,participant,idempotency_key)` и глобальный условный UNIQUE `(execution_namespace,provider,external_reference)` при исполнении; различать платёжные namespace среды. Только мигратор пишет доказанный исторический импорт, runtime не может имитировать старую цепочку. Не ослаблять защиту для NULL.
- [ ] Повторить RED и `pnpm -F @refref/referral test:db test/adjustments.integration.test.ts test/custom-rewards.integration.test.ts` → SQL отказы, обычные U manual/operator, void, restoration и revocation без изменений. Убедиться, что схема на втором старте не меняется.
- [ ] Commit `feat(db): protect historical partner obligations and execution evidence`.

### Task 2: Свести одобрение, резерв и долг в одно чтение

**Files:** Create `PP/settlement.ts`, `C/src/partner/settlement.ts`, `R/test/partner-settlement.integration.test.ts`; Modify `R/src/index.ts`, `C/src/apps/v1/index.ts`.

**Interfaces:** Produces `wallet(tx:Transaction,projectId:string,participantId:string,currency:Currency):Promise<Balance>`, `lockWallet(tx:Transaction,key:WalletKey):Promise<void>`, `decideCommission(tx:Transaction,actor:Principal,input:Decision):Promise<void>`; `Balance={eligibleMinor:bigint;reservedMinor:bigint;completedMinor:bigint;availableMinor:bigint}`. Wire отдаёт десятичные строки, новые суммы не приводить к JS number.

- [ ] RED `separateAmounts`: 1000 approved, −50 историческое, 200 processing, 300 completed, другую валюту и уже disbursed не считать. `expect(rub).toEqual({eligibleMinor:950n,reservedMinor:200n,completedMinor:300n,availableMinor:450n})`. Одновременно запросить 450 и отозвать одобрение на 1000; не допустить двух успехов.
- [ ] `pnpm -F @refref/referral test:db test/partner-settlement.integration.test.ts -t separateAmounts` → нет согласованного wallet.
- [ ] По F `lockParticipantCurrency` после R1–R3 сериализовать изменения на `(project,participant,currency)`, при нескольких ключах бинарно отсортировать; **затем** взять строки решений/заявок и перечитать остаток. Два независимых агрегата earnings и payouts. Только сумма approved cash без disbursedAt с дельтами, минус requested/processing и completed. Не допускать снятия покрытия резерва/выплаты сменой решения; отрицательная историческая сумма сама по себе не доказывает выплату. Не применять запрет долга к доказанному возврату. Ограничение прямой выдачи владельцу относится к **cash**, не к скидке (Task 2a).
- [ ] GREEN: та же команда и случаи rejected, pending, mix валют/программ, disbursed, `0`, сумма за пределом safe integer, foreign project. Сверить с независимым SQL F, включая signed values. Обязателен вызов обновлённого `wallet` в сценарии гонки Task 3.
- [ ] Commit `port(wallet): isolate approvals and compute exact withdrawable cash`.

В Task 2 проверить `A=-100, B=+100` в одной валюте. Старый общий wallet F остаётся сверяемым. Если долг возник от новых adjustments и право взаимозачёта не установлено, отдельно показать долг A и начисления B и удержать спорную заявку до решения. Не трактовать общий ноль как доказательство юридического погашения долга. Если нужен строго раздельный вывод — до активации таких условий отдельная область проекта либо согласованная миграция и распределение, не выдумывать доли старых payout.

### Task 2a: Развести решение, полную выдачу legacy и заявку

**Files:** Create `K/test/partner-decisions.db.test.ts`; Modify `PP/settlement.ts`, `C/src/partner/settlement.ts`, `C/src/apps/v1/index.ts`, `R/src/index.ts`, `K/src/console-routes.ts`, `K/test/console-route-table.ts`, `R/test/partner-settlement.integration.test.ts`. Источники B `W/server/api/routers/rewards.ts:179–295`, F `D/src/payouts.ts:469–588`, `W/server/api/referral-first-payment.integration.test.ts:3792–3858`.

**Interfaces:** Consumes `decideCommission`, `lockWallet`, `commission_net`. Produces `disburseLegacy(tx:Transaction,actor:Principal,input:{projectId:string;id:string}):Promise<void>` и `payoutManaged:boolean` в чтении P07. POST `/partner/commissions/:id/decision` (`status:'approved'|'rejected'|'pending_disbursal'`) и `/disburse` (пустой объект, не arbitrary status) в P04 project scope, обе возвращают `{id,status,disbursedAt:string|null,payoutManaged}` из актуальной проекции.

- [ ] RED `decisionIsNotPayment`: `expect(approved.disbursedAt).toBeNull(); expect(requests).toEqual([]); expect(balanceAfterApproval.availableMinor).toBe(325n)`. Вернуть в pending, отклонить, снова одобрить; чужой проект, member, бывший admin, произвольный статус, `disbursed` через decision и повторная правка строки с `disbursedAt` запрещены. Синтетическая старая строка с `status:'approved'` и непустой датой не возвращается в оборот.
- [ ] RED `linkedDiscount`: у одного владельца 325 minor cash и discount 1000. `expect([cash.payoutManaged,discount.payoutManaged]).toEqual([true,false]); expect(linkedCash.statusCode).toBe(403); expect(given.status).toBe('disbursed'); expect(after.availableMinor).toBe(325n)`. Включить скидку от исторического classic после перевода программы в server tracking. Независимый approved cash без владельца и tracking можно отметить выданным полностью. Гонка двух отметок, смена owner, rejected и неутверждённое pending через прямой POST → не более одной допустимой отметки; ноль изменений `public.reward_fulfillment`, payout и исходной metadata.
- [ ] `pnpm -F @refref/core test:db test/partner-decisions.db.test.ts` и `pnpm -F @refref/referral test:db test/partner-settlement.integration.test.ts` → нет протокола отдельной выдачи.
- [ ] GREEN: обе операции `admin:true`, live owner/admin и actor из merchant session, под блокировками перечитать принадлежность и состояние. Статус append-only, terminal `disbursed` или ненулевой `disbursedAt` неизменяемы. Прямой POST требует **approved** как в UI B/F, не возвращать допуск pending из прежней серверной проверки. Для cash отказ при owner, first-only, server tracking, frozen/offer, недоказанном режиме или занятом покрытии. Для подтверждённого legacy discount не использовать эти cash-запреты и не требовать банковских реквизитов. Одно решение с actor и серверным временем, `disbursedAt` выводить из него либо исходной даты; это запись о выдаче, не команда перевода, списания купона или webhook. Переиспользовать тот же предикат `payoutManaged` в P07, не вычислять на клиенте.
- [ ] Повторить обе команды и `pnpm -F @refref/referral test:db test/custom-rewards.integration.test.ts -t fulfillment` → PASS, независимые U manual cash и отзыв non-cash; проверку конфликта резерва повторить с настоящим `requestPayout` в Task 3.
- [ ] Commit `port(settlement): separate approval and legacy discount disbursement from cash payouts`.

### Task 3: Исполнять только доказанную заявку и не платить повторно

**Files:** Create `PP/payouts.ts`, `R/test/partner-payouts.integration.test.ts`; Modify `C/src/partner/settlement.ts`, `R/src/index.ts`. Source F `packages/types/src/partner-program.ts`, `D/src/payouts.ts:111–468`.

**Interfaces:** Produces `requestPayout(tx,userId,input)`, `claimPayout(tx,actor,input)`, `completePayout(tx,actor,input)`, `rejectPayout(tx,actor,input)` → `Promise<PayoutView>`; `tx:Transaction`, `userId:string`, `actor:Principal`, input — точный тип своей Zod-команды. Сессия определяет actor; значение `PAYOUT_MANUAL_EXECUTION_NAMESPACE` назначает сервер.

- [ ] RED `oneTransfer`: два запроса на последние деньги через разные соединения и два оператора. `expect(accepted).toHaveLength(1); expect(assigned).toHaveLength(1); expect(repeat.id).toBe(first.id); expect(after.availableMinor).toBe(beforeCompletion.availableMinor)`. Портировать F `referral-first-payment.integration.test.ts:1442–1675,3972–4554` и `partner-self-service.integration.test.ts`, добавить реальный барьер DB. Один request key на USD и RUB одновременно → ровно один резерв, второму 409; после захвата повтор того же actor при изменённом namespace не новый claim. Повторить гонку Task 2a с заявкой и отменой решения.
- [ ] `pnpm -F @refref/referral test:db test/partner-payouts.integration.test.ts` → нет операций. Проверить 503 при пустом namespace и отсутствие изменений при таймауте оператора.
- [ ] После participant locks до wallet сериализовать `(project,participant,idempotencyKey)` без валюты по F `D/src/payouts.ts:124–158`, сверять все факты повтора **до** проверки доступного остатка. Зафиксировать права при каждой записи, не доверять роли из старого claim. Для complete по F `W/server/api/routers/payouts.ts:87–108` требовать `paymentAndNoRefundVerified:true`, `externalReference` trimmed 1–200, для reject `reason` trimmed 1–500 и после claim `transferNotExecutedVerified:true`. Повтор подтверждения сверять внутри той же заявки: SQL F `0004:119–121` уникализирует запрос и внешний reference, не каждый `confirmationKey` во всех проектах.
- [ ] Owner подтверждён: после lock проверить повтор по ключу, тому же пользователю, сумме, валюте, исходным `name` 1–200 и `details` 1–1000; разница → конфликт. Сохранить актуального получателя и неизменяемую копию с providedBy/At. `requested→processing` только owner/admin проекта с назначением себя, method/provider manual и namespace; повтор захвата не новый перевод. `requested→rejected` оператором; `processing→rejected` только назначенным после доказанного неисполнения. `processing→completed` только им, сумма/валюта точны, createdAt ≤ completedAt ≤ now, проверены движение/отсутствие возврата, внешний reference уникален в namespace/provider. Повтор после обрыва сверяет исполнителя, reference, ключ и время. Никогда не «переисполнять» банковский перевод из POST. После отзыва роли назначенного не передавать claim автоматически: заморозить и потребовать документированной двойной сверки на стороне оператора.
- [ ] Повтор RED и Task 2; гонки completion/rejection, чужая ссылка между проектами, изменение реквизитов после запроса и рестарт остаются воспроизводимыми. Отказ не переводит деньги и не освобождает неизвестный перевод, завершение снимает резерв и увеличивает completed на ту же величину.
- [ ] Commit `port(payouts): serialize partial withdrawals and prove manual completion`.

### Task 4: Применять возвраты как дельты к исходному факту

**Files:** Create `PP/adjustments.ts`, `R/test/partner-adjustments.integration.test.ts`, `A/test/partner-adjustments.db.test.ts`; Modify `C/src/partner/offer.ts`, `R/src/index.ts`, `PP/{events,offer}.ts`, `A/src/routes/partner/offer.ts`, `A/partner-openapi.yaml` генератором.

**Interfaces:** Produces POST `/tracking/v1/offer/adjust` по scope P05 и `adjust` grant. `Adjustment={orderId:string;externalOperationId:string;kind:'refund'|'dispute_loss'|'cancellation'|'restoration';currency:Currency;amountMinor:string;occurredAt:string;evidenceId:string;reversesExternalOperationId?:string}` плюс `productId,programId,customerExternalId,resourceType:order|invoice`. Ответ `{adjustmentId,orderId,externalOperationId,state:'applied'|'pending'|'review',duplicate}`. Применяется и к старым подтверждённым order при наличии согласованного правила, без добавления поля в frozen.

- [ ] RED `partialThenRestore`: paid 1000, approved 101, completed 101. Возвраты 300 и 200, восстановление 200 второго. `expect(netSeries).toEqual([101n,71n,51n,71n]); expect(deltas).toEqual([-30n,-20n,20n]); expect(final.availableMinor).toBe(-30n)`. Отдельно перед начислением, при reserve/processing, после полного возврата; повтор каждой операции и restoration сверх дебета.
- [ ] `pnpm -F @refref/referral test:db test/partner-adjustments.integration.test.ts` и `pnpm -F @refref/api test:db test/partner-adjustments.db.test.ts` → нет ресурса и проводок.
- [ ] Идентичность `(project,source,externalOperationId)` плюс сверка нормализованных фактов (включая тип, сумму, заказ, валюту, дату, стороны); source задан сервером, H квалифицирует ID банком/продавцом. До покупки сохранить pending под тем же порядком блокировки ресурса, при записи покупки применить ожидающее; без отдельного бесконечного poll. На пропавшем основании restoration удерживать pending до исходной операции; при расхождении валюты, превышении исходного paid/отдельного дебета или неизвестной политике → review и блокировка вывода спорного остатка до разбора. Применять по неизменяемой последовательности, не сортировать задним числом. Для суммы `original>0` считать `target=halfUp(original*remainingPaid,originalPaid)`, `delta=target-previousTarget`, даже для fixed только если согласовано. Нет adjustment у zero. Доказательство (в т.ч. позднее) принятого исполнения сохраняется даже при долге; запретить новый claim/вывод при непокрытии. Никакого автоматического повторного перевода или восстановления права на код.
- [ ] GREEN: повторить обе команды, `pnpm -F @refref/api openapi:partner`, `pnpm -F @refref/referral test:db test/adjustments.integration.test.ts test/partner-payouts.integration.test.ts`. Сверить gross/net/hold и отсутствие вторых проводок после P05 replay, status `review` не считать успешно зачисленным. Выплаченные и исторические ACK не переписываются.
- [ ] Commit `feat(settlement): reconcile invoice refunds with immutable partner deltas`.

### Task 5: Показать точные суммы только уполномоченным сторонам

**Files:** Create `K/test/partner-payouts.db.test.ts`, `W/components/partner/{wallet,payout-requests}.tsx`, `W/routes/_app/$workspaceId/_shell/$projectId/payouts.tsx`, `W/partner-payouts.test.tsx`; Modify `C/src/partner/{portal,settlement}.ts`, `PP/{portal,code-stats}.ts`, `K/src/{partner,console-routes}.ts`, `K/test/console-route-table.ts`, `W/routes/participant-portal/index.tsx`, `W/lib/console-nav.ts`, `W/routeTree.gen.ts` только генератором.

**Interfaces:** Consumes P04 `partnerClient`, P05 partner merchant и Tasks 2–4, включая уже зарегистрированные decision и disburse Task 2a. Produces owner `/apps/v1/partner/projects/:projectId/{wallet,commissions,payouts}` GET и POST `payouts`; merchant `/partner/payouts` в project scope и действия `claim/complete/reject`. История с cursor; роли и фильтры на сервере.

- [ ] RED `payoutVisibility`: один оплаченный счёт с двумя правилами и второй код без продаж. `expect(metrics.paidPurchases).toBe(1); expect(metrics.paidAmountMinor).toBe('1000'); expect(publicBody).not.toContain(recipient.details); expect(other.statusCode).toBe(404)`. Проверить собственный ledger, задержку ответа после logout, двойное нажатие, бан и истёкшее членство.
- [ ] `pnpm -F @refref/core test:db test/partner-payouts.db.test.ts` и `pnpm -F @refref/webapp test:run src/partner-payouts.test.tsx` → нет экранов и проекций.
- [ ] P04 code stats по frozen сохранить; добавить отдельно confirmed offer, корректировки и net, не агрегировать платежи через join на rule rows и не прибавлять zero к paid. Owner видит свою историю и реквизиты при редактировании, сотрудник — только то, что нужно для конкретного полномочия; реквизиты назначения для исполнения только уполномоченному назначенному, без общего экспорта, клиентского persisted cache и логов. Русские формы, валюты, категории/статусы, понятные причины удержания, подтверждение и защита от stale responses; UI не подменяет серверную проверку.
- [ ] Повторить RED, `pnpm -F @refref/webapp build`, P04 `partner-pages.test.tsx`, `pnpm -F @refref/core test:db test/partner.db.test.ts`, U `db` проверки fulfillment из Task 1. В браузере пройти заявку → захват → подтверждение и отказ отдельной заявки. На `202` не показывать выполненную выдачу U; U webhook никогда не меняет payout.
- [ ] Commit `feat(console): expose scoped partner balances and audited operator actions`.

**Приёмка:** совпадают все исходные контрольные суммы P09, проводки дополняют, но не меняют ACK; нет отрицательных доступных к выводу сумм, долг виден отдельным состоянием. **Откат:** закрыть новые заявки/claim, продолжить учёт поступивших доказательств, сохранить assigned, namespace и все резервы. Сопоставить движения с внешними подтверждениями до возобновления. После первой реальной выплаты — только восстановление проверенного журнала с повтором фактов или исправление вперёд по P10.
