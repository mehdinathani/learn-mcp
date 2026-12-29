/**
 * The two sample companies' sales policies for step 9.
 *
 * Company A is the shared-tier company from step 7; company B is the
 * dedicated-tier (enterprise) company. Both have discounts, returns and credit
 * terms, and company B has the lower discount limit, so the same question can
 * show each company its own rule.
 *
 * Every rule is written on its own numbered line. `splitNumberedRules` turns
 * each line into one passage, keeping the rule number as the line number, so an
 * answer can cite "discounts line 3" and a person can check that exact rule.
 *
 * Override SHARED_ORG_ID or ENTERPRISE_ORG_ID in `.env.embed` if your own
 * companies have different ids.
 */

export type PolicyDocumentDefinition = {
  /** Stable name used to replace the document on a later run. */
  key: string;
  title: string;
  text: string;
};

export type PolicyCompany = {
  /** Stable name used by the retrieval eval question set. */
  key: "shared" | "enterprise";
  label: string;
  orgId: string;
  database: "shared" | "enterprise";
  documents: PolicyDocumentDefinition[];
};

export const SHARED_ORG_ID =
  process.env.SHARED_ORG_ID?.trim() || "8402448f-ef93-4241-b140-4756a4bbe874";

export const ENTERPRISE_ORG_ID =
  process.env.ENTERPRISE_ORG_ID?.trim() || "af9ad478-0b06-4016-8264-cdab099d4782";

export const SHARED_POLICIES: PolicyDocumentDefinition[] = [
  {
    key: "discounts",
    title: "Discounts policy",
    text: `
1. Sales staff may give a standard discount of up to 10% on any order without approval.
2. A discount between 11% and 15% needs approval from the sales manager before the order is confirmed.
3. Discounts above 15% are not allowed for any customer or order.
4. Discounts do not apply to shipping charges or taxes.
5. The discount is recorded on the order and shown separately on the invoice.
6. A new customer may receive a first-order discount of up to 10% only when the sales manager approves it.
`.trim(),
  },
  {
    key: "returns",
    title: "Returns policy",
    text: `
1. Customers may return unopened goods within 30 days of delivery for a full refund.
2. Opened goods may be returned within 14 days only if they are faulty or damaged.
3. Faulty or damaged goods must be reported within 7 days of delivery with a photo of the damage.
4. Custom-cut or special-order items cannot be returned unless they are faulty.
5. Refunds are paid to the original payment method within 10 business days of the returned goods arriving.
6. Returned goods need a return authorisation number from the sales team before they are sent back.
`.trim(),
  },
  {
    key: "credit-terms",
    title: "Credit terms",
    text: `
1. Standard credit terms are payment in full within 30 days of the invoice date.
2. Credit is offered only to business customers that have passed a credit check.
3. The credit limit is set when the account is opened and reviewed every 12 months.
4. Orders that would exceed a customer's credit limit are held until the account is paid or the limit is raised.
5. Late payments more than 15 days overdue pause new credit orders until the balance is cleared.
6. A 2% late fee applies to invoices unpaid more than 30 days after the due date.
`.trim(),
  },
];

export const ENTERPRISE_POLICIES: PolicyDocumentDefinition[] = [
  {
    key: "discounts",
    title: "Discounts policy",
    text: `
1. Sales staff may give a standard discount of up to 5% on any order without approval.
2. A discount between 6% and 10% needs approval from the sales manager before the order is confirmed.
3. Discounts above 10% are not allowed for any customer or order.
4. Discounts do not apply to shipping charges or taxes.
5. The discount is recorded on the order and shown separately on the invoice.
6. A new customer may receive a first-order discount of up to 5% only when the sales manager approves it.
`.trim(),
  },
  {
    key: "returns",
    title: "Returns policy",
    text: `
1. Customers may return unopened goods within 30 days of delivery for a full refund.
2. Opened goods may be returned within 14 days only if they are faulty or damaged.
3. Faulty or damaged goods must be reported within 7 days of delivery with a photo of the damage.
4. Custom-cut or special-order items cannot be returned unless they are faulty.
5. Refunds are paid to the original payment method within 10 business days of the returned goods arriving.
6. Returned goods need a return authorisation number from the sales team before they are sent back.
`.trim(),
  },
  {
    key: "credit-terms",
    title: "Credit terms",
    text: `
1. Standard credit terms are payment in full within 30 days of the invoice date.
2. Credit is offered only to business customers that have passed a credit check.
3. The credit limit is set when the account is opened and reviewed every 12 months.
4. Orders that would exceed a customer's credit limit are held until the account is paid or the limit is raised.
5. Late payments more than 15 days overdue pause new credit orders until the balance is cleared.
6. A 2% late fee applies to invoices unpaid more than 30 days after the due date.
`.trim(),
  },
];

export function policyCompanies(): PolicyCompany[] {
  return [
    {
      key: "shared",
      label: "shared-tier company A",
      orgId: SHARED_ORG_ID,
      database: "shared",
      documents: SHARED_POLICIES,
    },
    {
      key: "enterprise",
      label: "enterprise-tier company B",
      orgId: ENTERPRISE_ORG_ID,
      database: "enterprise",
      documents: ENTERPRISE_POLICIES,
    },
  ];
}
