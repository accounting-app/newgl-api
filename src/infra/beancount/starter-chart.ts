import { randomUUID } from "node:crypto";

import { parseBeancount, type BeancountDocument } from "@/infra/beancount/parser";

// The books every new company starts with: a plain small-business chart of accounts, no transactions and no balances.
// (Accounts the app needs later, such as Accounts Receivable and Accounts Payable, are created the first time they are used.)
type Starter = { path: string; name: string; category: string; subtype: string };

const STARTER_ACCOUNTS: Starter[] = [
  { path: "Assets:Bank:Cash", name: "Cash", category: "BANK", subtype: "Cash on hand" },
  { path: "Assets:Bank:Checking", name: "Checking", category: "BANK", subtype: "Checking" },
  { path: "Assets:Bank:Savings", name: "Savings", category: "BANK", subtype: "Savings" },
  { path: "Assets:Current:Inventory-Asset", name: "Inventory Asset", category: "OTHER_CURRENT_ASSET", subtype: "Inventory" },
  { path: "Assets:Current:Prepaid-Expenses", name: "Prepaid Expenses", category: "OTHER_CURRENT_ASSET", subtype: "Prepaid Expenses" },
  { path: "Assets:Current:Uncategorized-Asset", name: "Uncategorized Asset", category: "OTHER_CURRENT_ASSET", subtype: "Other Current Assets" },
  { path: "Assets:Current:Undeposited-Funds", name: "Undeposited Funds", category: "OTHER_CURRENT_ASSET", subtype: "Undeposited Funds" },
  { path: "Liabilities:Current:Payroll-Tax-Liabilities", name: "Payroll Tax Liabilities", category: "OTHER_CURRENT_LIABILITY", subtype: "Payroll Tax Payable" },
  { path: "Equity:Opening-Balance-Equity", name: "Opening Balance Equity", category: "EQUITY", subtype: "Opening Balance Equity" },
  { path: "Equity:Retained-Earnings", name: "Retained Earnings", category: "EQUITY", subtype: "Retained Earnings" },
  { path: "Equity:Owners-Equity", name: "Owner's Equity", category: "EQUITY", subtype: "Owner's Equity" },
  { path: "Income:Services", name: "Services", category: "INCOME", subtype: "Service/Fee Income" },
  { path: "Income:Sales-of-Product-Income", name: "Sales of Product Income", category: "INCOME", subtype: "Sales of Product Income" },
  { path: "Income:Refunds-Allowances", name: "Refunds-Allowances", category: "INCOME", subtype: "Discounts/Refunds Given" },
  { path: "Income:Uncategorized-Income", name: "Uncategorized Income", category: "INCOME", subtype: "Service/Fee Income" },
  { path: "Expenses:Cost-of-Goods-Sold", name: "Cost of Goods Sold", category: "EXPENSE", subtype: "Supplies & Materials - COGS" },
  { path: "Expenses:Contractors", name: "Contractors", category: "EXPENSE", subtype: "Cost of labor - COS" },
  { path: "Expenses:Accounting-Fees", name: "Accounting Fees", category: "EXPENSE", subtype: "Legal & Professional Fees" },
  { path: "Expenses:Advertising", name: "Advertising", category: "EXPENSE", subtype: "Advertising/Promotional" },
  { path: "Expenses:Bank-Charges", name: "Bank Charges", category: "EXPENSE", subtype: "Bank Charges" },
  { path: "Expenses:Dues-Subscriptions", name: "Dues & Subscriptions", category: "EXPENSE", subtype: "Dues & subscriptions" },
  { path: "Expenses:Insurance", name: "Insurance", category: "EXPENSE", subtype: "Insurance" },
  { path: "Expenses:Legal-Professional-Fees", name: "Legal & Professional Fees", category: "EXPENSE", subtype: "Legal & Professional Fees" },
  { path: "Expenses:Meals-and-Entertainment", name: "Meals and Entertainment", category: "EXPENSE", subtype: "Entertainment Meals" },
  { path: "Expenses:Office-Expenses", name: "Office Expenses", category: "EXPENSE", subtype: "Office/General Administrative Expenses" },
  { path: "Expenses:Office-Expenses:Office-Supplies", name: "Office Expenses:Office Supplies", category: "EXPENSE", subtype: "Other Business Expenses" },
  { path: "Expenses:Office-Expenses:Shipping", name: "Office Expenses:Shipping", category: "EXPENSE", subtype: "Freight & Delivery" },
  { path: "Expenses:Office-Expenses:Software-Apps", name: "Office Expenses:Software & Apps", category: "EXPENSE", subtype: "Other Business Expenses" },
  { path: "Expenses:Payroll-Expenses", name: "Payroll Expenses", category: "EXPENSE", subtype: "Payroll Expenses" },
  { path: "Expenses:Payroll-Tax-Expenses", name: "Payroll Tax Expenses", category: "EXPENSE", subtype: "Payroll Tax Expenses" },
  { path: "Expenses:Rent-or-Lease", name: "Rent or Lease", category: "EXPENSE", subtype: "Rent or Lease of Buildings" },
  { path: "Expenses:Repair-Maintenance", name: "Repair & Maintenance", category: "EXPENSE", subtype: "Repair & Maintenance" },
  { path: "Expenses:Supplies", name: "Supplies", category: "EXPENSE", subtype: "Supplies & Materials" },
  { path: "Expenses:Taxes-Licenses", name: "Taxes & Licenses", category: "EXPENSE", subtype: "Taxes Paid" },
  { path: "Expenses:Travel", name: "Travel", category: "EXPENSE", subtype: "Travel" },
  { path: "Expenses:Travel:Airfare", name: "Travel:Airfare", category: "EXPENSE", subtype: "Travel" },
  { path: "Expenses:Travel:Hotels", name: "Travel:Hotels", category: "EXPENSE", subtype: "Travel" },
  { path: "Expenses:Travel-Meals", name: "Travel Meals", category: "EXPENSE", subtype: "Travel Meals" },
  { path: "Expenses:Uncategorized-Expense", name: "Uncategorized Expense", category: "EXPENSE", subtype: "Other Miscellaneous Service Cost" },
  { path: "Expenses:Utilities", name: "Utilities", category: "EXPENSE", subtype: "Utilities" },
  { path: "Expenses:Utilities:Electricity", name: "Utilities:Electricity", category: "EXPENSE", subtype: "Utilities" },
  { path: "Expenses:Utilities:Internet", name: "Utilities:Internet", category: "EXPENSE", subtype: "Utilities" },
  { path: "Expenses:Utilities:Phone", name: "Utilities:Phone", category: "EXPENSE", subtype: "Utilities" },
  { path: "Income:Other:Interest-Earned", name: "Interest Earned", category: "OTHER_INCOME", subtype: "Interest Earned" },
  { path: "Income:Other:Other-Miscellaneous-Income", name: "Other Miscellaneous Income", category: "OTHER_INCOME", subtype: "Other Miscellaneous Income" },
  { path: "Expenses:Other:Miscellaneous", name: "Miscellaneous", category: "OTHER_EXPENSE", subtype: "Other Miscellaneous Expense" },
  { path: "Expenses:Other:Penalties-Settlements", name: "Penalties & Settlements", category: "OTHER_EXPENSE", subtype: "Penalties & Settlements" },
  { path: "Expenses:Other:Reconciliation-Discrepancies", name: "Reconciliation Discrepancies", category: "OTHER_EXPENSE", subtype: "Other Miscellaneous Expense" }
];

export function genericStarterDocument(company: string, now: Date = new Date()): BeancountDocument {
  const stamp = now.toISOString();
  const lines = [
    ";; -*- mode: beancount; -*-",
    `option "title" "${company.replace(/"/g, "'")}"`,
    'option "operating_currency" "USD"',
    "",
    "2024-01-01 commodity USD",
    '  name: "US Dollar"',
    "",
    ";; ---- Chart of accounts ----"
  ];
  STARTER_ACCOUNTS.forEach((account, index) => {
    lines.push(
      `2024-01-01 open ${account.path} USD`,
      `  id: "${randomUUID()}"`,
      `  name: "${account.name}"`,
      `  qbo-category: "${account.category}"`,
      `  qbo-subtype: "${account.subtype}"`,
      `  account-number: "${1000 + index * 10}"`,
      '  status: "ACTIVE"',
      `  created-at: "${stamp}"`,
      '  allow-manual-entries: "TRUE"'
    );
  });
  return parseBeancount(lines.join("\n") + "\n");
}
