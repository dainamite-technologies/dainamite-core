# CPQ ↔ Billing — od oferty do faktury (pełny proces)

Przewodnik krok po kroku przez **cały łańcuch**: od oferty w CPQ, przez
aktywację zamówienia, po fakturę cykliczną w module billing. Mówi, **co
kliknąć** i **gdzie jest styk** obu modułów.

> CPQ **sprzedaje** (oferta → zamówienie → subskrypcja). Billing
> **rozlicza cyklicznie** (konto → pozycje → przebieg → faktura).
> Łącznikiem jest pakiet **`@dainamite/cpq-billing-connector`** —
> nasłuchuje zdarzeń CPQ o subskrypcjach i przekłada je na operacje
> billingowe. Connector jest zarejestrowany w
> [`src/modules.ts`](../src/modules.ts) (po `cpq` i `billing`).

Ten manual jest **spinaczem** dwóch istniejących przewodników — nie
powiela ich:

- CPQ, szczegóły klikania: [`cpq-quote-to-order-conversion.md`](cpq-quote-to-order-conversion.md)
- Billing, szczegóły klikania: [`billing-ui-testing.md`](billing-ui-testing.md)

---

## Zanim zaczniesz

1. Aplikacja uruchomiona (`yarn dev`) — otwórz `http://localhost:3000`.
   Dev runtime musi mieć **uruchomione background services** (worker
   `events` i kolejka) — bez nich styk CPQ→billing nie zadziała.
2. Zaloguj się jako **super admin** i ustaw w prawym górnym rogu
   właściwy **tenant** (dane demo billingu są na tenancie **GIX**).
3. CPQ musi mieć skonfigurowane **oferty** (offerings/specs) na tym
   tenancie.

---

## Jak to działa — łącznik CPQ → Billing

Connector ma 8 subskrybentów zdarzeń CPQ: **wszystkie 8 działają
end-to-end**:

| Zdarzenie CPQ | Co robi connector |
|---|---|
| `cpq.subscription.activated` | zakłada konto billingowe + pozycje |
| `cpq.subscription.amended` | dodaje pozycje + proracja, kończy usunięte |
| `cpq.subscription.renewed` | przedłuża `bill end date` pozycji trwających do końca okresu, kończy usunięte pozycje, dodaje nowe pozycje |
| `cpq.subscription.cancelled` | ustawia `bill end date` na pozycjach |
| `cpq.subscription.merged` | przepina pozycje na subskrypcję docelową |
| `cpq.subscription.superseded` | domyka pozycje pominięte przy scaleniu |
| `cpq.subscription_item.status_changed` | wstrzymanie / zawieszenie / grace → okres statusu linii w billingu (także z datą w przyszłości: CPQ wysyła zdarzenie od razu, a status w CPQ zmienia się w tym dniu); wznowienie → zamyka tylko okres trwający w dniu wznowienia (dzień przed) i usuwa zaplanowane okresy wymienione w `cancelledScheduled` (wznowienie z datą przed zaplanowaną pauzą ją anuluje); innych późniejszych okresów nie rusza, więc spóźnione lub powtórzone zdarzenie nie kasuje kolejnej pauzy |
| `cpq.subscription.terminated` | kończy pozycje jak `cancelled` (flaga `wholeSubscription` z chwili wysłania: `true` → wszystkie pozycje subskrypcji, inaczej tylko wymienione pozycje i ich urządzenia; konektor nie czyta bieżącego statusu w CPQ). Wysyłany też przy usunięciu subskrypcji (cała, data dzisiejsza) lub pozycji subskrypcji (tylko ta pozycja) |

> **Okres rozliczeniowy, fazy cen, status linii.** Opłata MRC z własnym okresem
> (np. „480 000 / rok") tworzy pozycję z własnym okresem billingu (`annually` / 1) i
> `sourceRef` z sufiksem `-1y`; miesięczna zostaje bez zmian. Fazy z oferty (np.
> „Free trial" 1 mies., „Promo 50%" 2 mies.) idą do billingu jako fazy *Fixed price*
> w tym samym zapisie. Więcej niż 12 faz na pozycję billing nie przyjmie, a okres
> dłuższy niż co 24 miesiące lub co 5 lat też nie. CPQ blokuje to już przy definicji:
> okres opłaty poza tym zakresem (walidacja V-CHG-3) i zmianę ceny, po której scalony
> harmonogram pozycji miałby ponad 12 faz (`MERGED_PHASES_TOO_MANY`). Jeśli taka opłata
> mimo to trafi do connectora (stare dane), connector ją **odrzuca** (nie obcina faz),
> loguje błąd `[cpq-billing-connector] charge refused…` z nazwami (klient, subskrypcja,
> produkt, opłata) i wysyła **powiadomienie** w aplikacji do użytkowników z uprawnieniem
> `cpq.inventory.manage`, z linkiem do subskrypcji CPQ; pozostałe opłaty powstają normalnie.
> Przy zmianie ARC odrzucona opłata zostawia w billingu poprzednią cenę i mówi o tym
> powiadomienie.

**Wniosek praktyczny:** cały handover CPQ → billing jest **automatyczny**.
Nowa sprzedaż zakłada konto + pozycje; zmiany ARC (amend/renew/cancel)
aktualizują pozycje same. Operator tylko **dokańcza dane konta**
(Część 2) i **uruchamia przebieg rozliczeniowy** (Część 3).

> **Proracja.** Cykl rozliczeniowy zna **billing**, nie CPQ ani connector.
> Pozycja dodana w trakcie cyklu dostaje w przebiegu **proporcjonalną
> linię** za niepełny okres, a pozycja zakończona po naliczeniu z góry —
> **korektę ujemną** za niewykorzystane dni (silnik billingu, Spec A).
> Connector niczego nie dolicza sam. CPQ wysyła tylko *co* i *kiedy* się
> zmieniło; polityka „anuluj na koniec okresu, bez zwrotu" to po prostu
> data efektywna na granicy okresu.

> **Opis pozycji na fakturze.** Pozycja billingowa ma opis
> `<produkt> - <opłata>`, domyślnie `Fibra 300 - Recurring charge` /
> `One-time charge`. Po włączeniu ustawienia connectora
> `invoice_line_charge_names` zamiast tekstu ogólnego idzie nazwa opłaty z CPQ
> (`Fibra 300 - Servicio mensual`):
> `yarn mercato cpq_billing_connector invoice-line-names --on [--tenant <id>]`.
> Dotyczy tylko pozycji utworzonych po włączeniu (README connectora).

---

## Część 1 — CPQ: oferta → zamówienie → subskrypcja

Pełna wersja: [`cpq-quote-to-order-conversion.md`](cpq-quote-to-order-conversion.md).
W skrócie:

1. **CPQ → CPQ Quotes → „+ New Quote"** → wybierz klienta.
2. **„Add Offering"** → wybierz ofertę → ilość i konfiguracja →
   **„Add to Quote"**.
3. **„Recalculate"**.
4. Odznaka statusu: `new → Ready → With Customer → Accepted`.
5. **„Convert to Order"** → strona zamówienia (`draft`).
6. **„Activate Order"** → status `active`, link **„View Inventory →"**.
7. Aktywacja wysyła **`cpq.subscription.activated`** → connector
   **automatycznie** zakłada w billingu konto i pozycje.

---

## Część 2 — Dokończ konto rozliczeniowe *(po aktywacji)*

Connector zakłada konto **z danymi zastępczymi** (CPQ nie przekazuje
wszystkich pól fakturowych) — uzupełnij je przed pierwszą fakturą.

1. **Billing → Billing Accounts** — znajdź konto `Customer <id>`.
2. **„Edit"** → popraw: **Name**, **Invoice email**
   (`billing+<id>@invalid.local`), **Invoice address** (`TBD` / `XX`),
   w razie potrzeby **Bill cycle** i **Next bill date** (connector
   ustawia ją na **datę aktywacji** — opłaty cykliczne są naliczane
   z góry, więc pierwszy okres trafia na pierwszą fakturę).
3. **Save changes**.
4. Sekcja **„Items"** — pozycje są już utworzone, z `Subscription ID`.

---

## Część 3 — Przebieg rozliczeniowy → faktura → księgowanie

Szczegóły UI: [`billing-ui-testing.md`](billing-ui-testing.md) sekcje 3–4.

1. **Uruchom przebieg**: **Billing → Bill Runs → New run**, tryb **Real**,
   *As-of date* (szczegóły w `billing-ui-testing.md` 4b). Albo przez API:

   ```bash
   POST http://localhost:3000/api/billing/runs
   { "mode": "real", "asOfDate": "2026-05-20" }
   ```

   Organizacja może też włączyć codzienny przebieg w **Billing settings**
   (opt-in, 4c).
2. **Billing → Bill Runs**: otwórz przebieg, sprawdź **outcomes** (przebieg
   w toku odświeża się sam).
3. **Billing → Billing Invoices**: otwórz fakturę roboczą.
4. **„Post invoice"**: status `draft → posted`. Wszystkie szkice przebiegu
   naraz: **„Post invoices (N)"** na stronie przebiegu.

---

## Część 4 — Zmiany subskrypcji (Amend / Renew / Cancel) — automatycznie

Konto i pozycje już istnieją (Część 1–2), więc dalsze zmiany subskrypcji
płyną do billingu **same**:

1. W CPQ utwórz ofertę typu **Amend**, **Renew** lub **Cancel** dla
   istniejącej subskrypcji (flow ARC — patrz
   [`.ai/skills/cpq/arc/SKILL.md`](../.ai/skills/cpq/arc/SKILL.md)).
2. Zaakceptuj ją → **Convert to Order** → **Activate Order**.
3. Aktywacja zamówienia ARC emituje zdarzenie. Connector je łapie i:
   - **Amend** — tworzy pozycje billingowe dla dodanych opłat (start =
     data efektywna); usuniętym pozycjom ustawia
     `bill end date = data efektywna − 1 dzień`. Proporcję za niepełny
     okres (i korektę za już opłacone z góry dni) liczy **przebieg
     rozliczeniowy**, nie connector.
   - **Renew** — przedłuża `bill end date` na pozycjach z terminem,
     dodaje pozycje nowego okresu od `newTermStart`.
   - **Cancel** — ustawia `bill end date` na wszystkich pozycjach
     subskrypcji.
   - **Merge** — przepina pozycje subskrypcji źródłowych na docelową;
     **Supersede** domyka ewentualne pozostałości.
4. Sprawdź w **Billing → Billing Items** (przefiltruj po koncie) —
   pozycje zaktualizowały się bez Twojej ingerencji.

> **Data efektywna.** Operacje ARC nie mają osobnego pola daty — biorą
> moment aktywacji zamówienia ARC jako datę efektywną zmiany.

---

## Ustawienia opcjonalne (CPQ i Billing)

Wszystkie są domyślnie wyłączone, więc bez zmiany ustawień zachowanie jest takie jak wcześniej.

- **CPQ, Konfiguracja → CPQ, "Aktywacja przed datą zamówienia"** (`allowActivationBeforeOrderDate`): pozwala wybrać datę aktywacji (instalacji) wcześniejszą niż data zamówienia, gdy zamówienie wprowadzono po instalacji. Data po dzisiejszej nadal wymaga `allowFutureProcessingDates`.
- **CPQ, "Nazwa subskrypcji"** (`subscriptionNaming`): `lines` (domyślnie) nazywa nową subskrypcję nazwami ofert, `code` nazywa ją jej kodem.
- **Billing, Konfiguracja → Billing, "Koniec okresu usługi na dokumentach i ekranach"** (`servicePeriodEndDisplay`): `last_day` (domyślnie) pokazuje ostatni dzień okresu ("14 gru - 13 sty"), `next_day` pokazuje dzień następny ("14 gru - 14 sty"). Dotyczy PDF-ów i ekranów administracyjnych; same okresy rozliczeniowe i naliczanie się nie zmieniają.
- **Billing, płatność do portfela**: numer referencyjny jest opcjonalny. Bez niego każda płatność jest zapisywana jako nowa (bez ochrony przed duplikatem).

## Co jest automatyczne, a co ręczne

| Etap | Stan |
|---|---|
| Oferta → zamówienie → aktywacja → subskrypcja (CPQ) | ✅ w CPQ |
| Nowa sprzedaż → konto + pozycje billingowe | ✅ **automatycznie** |
| Uzupełnienie danych fakturowych na koncie | ✍️ ręcznie (Część 2) |
| Amend / Renew / Cancel / Merge → aktualizacja billingu | ✅ **automatycznie** |
| Wstrzymanie / zawieszenie / wznowienie / zakończenie w inwentarzu CPQ → status i daty końca w billingu | ✅ **automatycznie** |
| Przebieg rozliczeniowy (bill run) | ✍️ UI (*New run*) / API, albo ⚙️ codziennie po włączeniu w ustawieniach |
| Przegląd i zaksięgowanie faktury | ✅ w UI billingu |

---

## Rozwiązywanie problemów

- **Po aktywacji nie pojawiło się konto/pozycje (nowa sprzedaż lub ARC).**
  Sprawdź background services (`yarn dev` → worker `events` + kolejka) —
  connector działa na kolejce persystentnej; oraz czy oglądasz właściwy
  tenant.
- **Connector nie połączył klienta.** `Customer ID` na koncie
  billingowym musi być identyczny z ID klienta w CPQ — to jedyny klucz
  łączący.
- **ARC nie zaktualizował pozycji.** Pozycje muszą mieć `Subscription ID`
  zgodne z subskrypcją CPQ (connector ustawia je przy aktywacji).
- **Brak pozycji dla opłaty z fazami.** Sprawdź powiadomienia (dzwonek):
  „Rozliczenia nie utworzyły opłaty" podaje klienta, subskrypcję, produkt, opłatę
  i powód. W logu workera to samo jako `[cpq-billing-connector] charge refused`,
  np. `too_many_phases` (ponad 12 scalonych faz). Uprość harmonogram w CPQ i
  powtórz zmianę.
- **Status linii nie zmienia się w billingu.** Status pozycji z CPQ zmienia się
  tylko w CPQ (billing pokazuje go tylko do odczytu); przy konflikcie okresów
  connector loguje `status period not created` i wysyła powiadomienie
  „Rozliczenia nie zapisały zmiany statusu" z nazwami pozycji i subskrypcji.
- **Status w CPQ zmienia się w dniu z daty.** Akcja z datą w przyszłości jest
  zaplanowana (strona subskrypcji: „Wstrzymanie: zaplanowano od …"); codzienne
  zadanie `cpq-inventory-status-schedule` (00:15 UTC) ją stosuje i wznawia pozycje
  po dacie końca wstrzymania. Dla istniejących tenantów zarejestruj je raz:
  `yarn mercato cpq status-schedule` (z `--run` od razu stosuje zaległe zmiany).
- **Przebieg nie utworzył faktury.** Konto musi mieć `Next bill date`
  w przeszłości (lub równą `asOfDate`) i aktywną, należną pozycję.
