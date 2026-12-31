---
title: How to share vehicle feeds with listing services and your website provider
audience: public
route: #/feeds
group: Add inventory
who: For dealers sending inventory to Facebook Marketplace, Google Vehicle Ads, Carsforsale.com or a website provider.
deploy: 2026-12
related: listing-descriptions, add-inventory, website-settings
---
## Create a feed

1. Under Connect, open Feeds. In Configuration, check Included statuses and Require a positive list price. The defaults include available vehicles with a price above zero.
2. Under Destinations, check each service you use. For Google Vehicle Ads, enter the store code from your Google Business Profile. Without it, the fulfillment field is blank. The feed also leaves exterior color blank, so plan to supply that separately.
   ![All three destinations selected with MAIN entered as the Google store code](img/vehicle-feeds-destinations.png)
3. Choose Save configuration, then Generate feed. Generate uses the last saved settings. Repeat both steps after changing them.
4. Check Last generated and the vehicle count under each destination. For a service that accepts a file upload, choose CSV or JSON under Formats before saving and generating. Download the file under Last run and check the reasons for any exclusions.

## Copy the full address for each service

Find the service heading and click inside Feed URL. Use Ctrl+A or Command+A inside the field to select even the part you can’t see, then copy it. If it starts with /public/ as in this example, put https://app.freedms.co before it. If it already starts with https://, use it as shown.

![Facebook Marketplace with the Feed URL ending in facebook.csv outlined](img/vehicle-feeds-address-annotated.png)

- For Facebook Marketplace, add the address ending in facebook.csv under Catalog, then Data feeds in Meta Commerce Manager.
- For Google Vehicle Ads, add the address ending in google.csv as a scheduled fetch for your vehicle ads data source in Google Merchant Center.
- For Carsforsale.com, give the address ending in carsforsale.csv to the service or your feed provider.

Set the pickup schedule with the service. Cadence preference in freeDMS does not schedule deliveries. Sold or removed cars drop out of the live feed right away. A listing may stay visible until the service checks again.

## Share a live inventory list with a website provider

Copy one of your full feed addresses. Keep everything through the last slash and replace just the filename with inventory.json. Give that address to your provider for a live list of available vehicles.

To check the list yourself, use inventory.html in place of inventory.json and open it in a browser. These addresses are public. A file downloaded from Last run only shows inventory at the time you generated it.
