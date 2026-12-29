# UPI Payment Runbook (Shopwave Support)

## Symptoms
- Customer says money was debited from their bank/UPI app but the order shows "Payment pending" or is not confirmed.

## General troubleshooting steps
1. Ask for the order ID and the UPI transaction reference (UTR). Never ask for OTP, UPI PIN or card details.
2. Open the payment gateway dashboard (Razorpay → Payments) and search by UTR or order ID.
3. Check the payment status:
   - `authorized` but not `captured` → the payment is waiting for capture. Trigger capture from the gateway dashboard or ask Finance to do it.
   - `failed` → the bank will auto-reverse the amount in 3–5 business days. Share the reversal reference with the customer.
   - `captured` → confirm the order manually in the order management system and notify the customer.
4. If the status is unclear or the amount is above ₹5,000, escalate to the Payments team.

## Escalation
- P1: any payment debited / order not confirmed case must be escalated to a human agent within 15 minutes.
- Include order ID, UTR, payment gateway status and customer contact in the escalation note.

## Known gap
- This runbook does not yet document the UTR reconciliation checklist for UPI PSP settlement delays. Until a verified fix is saved in memory, agents should escalate these cases to a human.
