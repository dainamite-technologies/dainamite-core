/**
 * Billing module command registry.
 *
 * Each file below side-effect-registers its commands via
 * `registerCommand(...)` from `@open-mercato/shared/lib/commands`.
 * Importing this barrel forces the registrations to run. The CRUD
 * factory's `commandId` lookups then resolve at request time.
 */
import './accounts'
import './items'
import './itemStatusPeriods'
import './usage'
import './runs'
import './invoices'
import './topups'
import './transactions'
import './statements'
import './settings'
import './payments'
import './walletPayments'
import './memos'
import './reservations'
import './fundingCheck'
import './modifyGrace'
