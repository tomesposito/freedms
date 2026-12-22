---
title: How to schedule service, open a repair order, sell parts and reorder stock
audience: public
group: Service and parts
who: For service advisors and parts staff booking shop time, recording repairs and keeping parts in stock.
deploy: 2026-12
related: work-a-lead, reconditioning, reports-and-accounting
---
## Book an appointment

If the customer is new, [add them from Leads](work-a-lead.html) first. For a counter sale without a repair, [go straight to Counter sale](#record-a-counter-sale).

1. Under Operations, choose Service.
2. Pick Day (UTC) on the Service board.
3. Choose Show day. Check Technician day load and the appointments grouped by status.
   ![Service board with a scheduled oil change and Repair orders for this day below the appointments](img/service-and-parts-board.png)
4. If a technician is missing, open Technicians and labor grid. You can add a technician with their skills and set hourly rates here.
   ![Technicians and labor grid showing Sam Rivera and the skills list](img/service-and-parts-tech.png)
5. On the Service board, choose Schedule appointment.
6. Select the Customer.
7. Choose a Vehicle or enter a Vehicle description.
8. Assign a Technician.
9. Choose the Required skill for the job.
10. Select the Advisor.
11. Enter the Start and End times.
12. Describe the customer’s request in Concern.
   ![Appointment for Jordan Lee with a technician, advisor and one hour for an oil and filter change](img/service-and-parts-appointment.png)
13. Choose Save appointment.

## Open a repair order

For a booked visit, choose the customer’s name on the board. On the saved appointment, choose Open repair order.
   ![Open repair order above the saved appointment for Jordan Lee](img/service-and-parts-open.png)
For a walk-in, choose Open walk-in repair order on the board. Select the customer on the new order.
   ![Walk-in repair order with Customer and Vehicle selectors](img/service-and-parts-walkin.png)

1. Check the vehicle, technician, required skill and advisor.
2. Choose the Pay type.
3. Check that Concern describes the work requested.
   ![New repair order showing the appointment details and Customer pay](img/service-and-parts-repair.png)
4. Under Line items, choose Add labor.
5. Enter the job description, hours and hourly rate.
6. Choose Add parts for each part used.
7. Select a Stocked part to track inventory. Free-text parts leave stock unchanged.
8. Check the quantity and unit price against the estimate.
   ![Half an hour of labor and one stocked oil filter total $57](img/service-and-parts-lines.png)
9. Under Inspection checklist, choose Add inspection item for each check.
10. Record the item and its Status. A needs-attention item creates a recommendation when you save.
   ![Tire tread recorded as ok in the inspection checklist](img/service-and-parts-inspection.png)
11. Choose Save repair order.

## Capture authorization and finish the repair

1. Check the saved estimate under Customer authorization. Save any changes before the customer signs.
   ![Customer authorization with the saved estimate, consent text and signature area](img/service-and-parts-authorize.png)
2. Enter the Signer name.
3. Have the customer sign using Draw or Type to sign.
4. Choose Capture signature.
5. When work is finished, set Status to Completed on the saved order.
   ![Saved repair order with Status set to Completed beside Pay type](img/service-and-parts-status.png)
6. Choose Save repair order. Completion deducts stocked parts. To reopen it, change Status to Open and save again. This restores the stocked parts.

To return to an order, look under Repair orders for this day on the Service board.

## Add a part to the catalog

1. Under Operations, choose Parts.
2. Search Catalog by part number, description, bin or location. Use Location to narrow the results.
   ![Parts catalog with search, Location and the on-hand count for oil filter OF-12](img/service-and-parts-catalog.png)
3. If the part is missing, choose Add part.
4. Enter the Part number and Description.
5. Fill in Bin location and Location.
6. Enter Cost (USD) and Retail (USD).
7. Enter Quantity on hand.
8. Set Reorder point to the count at which you want to reorder.
   ![Oil filter in bin B12 with four on hand and a reorder point of three](img/service-and-parts-part.png)
9. Choose Save part.

To set stock aside for a repair, select the part and repair order under On-hand reservations. Enter the quantity and choose Reserve stock.
   ![On-hand reservations with a repair order, optional customer and quantity](img/service-and-parts-reserve.png)

## Record a counter sale

1. In Parts, select the Part under Counter sale. Check the on-hand and reserved counts.
2. Enter Quantity.
3. Check Unit price (USD).
4. Select a Customer or leave Walk-in.
   ![Counter sale of one oil filter to a walk-in customer for $12](img/service-and-parts-sale.png)
5. Choose Record sale.
6. Check Recent sales for the quantity and total.
   ![Recent sales showing the $12 walk-in sale](img/service-and-parts-recent.png)

## Reorder and receive parts

> Purchase orders are local records. No vendor ordering or transmission is included. Send your order to the vendor separately.

1. On the Reorder list, choose Order beside the part number. For example, Order OF-12 starts an order for the oil filter.
   ![Reorder list with Order OF-12 after stock falls to three](img/service-and-parts-reorder.png)
2. Under Purchase orders, enter Vendor name.
3. Check the part, quantity and cost for each order line. Use Add line (maximum 8) for more parts.
   ![Create purchase order for six oil filters at $6 each](img/service-and-parts-order.png)
4. For a customer request, check Special order on the line.
5. Link that special order to a customer or repair order. You can track it under Special orders.
6. Choose Create local PO.
7. When the shipment arrives, enter only the number delivered in Receive quantity.
   ![Open purchase order with six filters outstanding and six entered for receipt](img/service-and-parts-receive.png)
8. Choose Receive selected quantities.
