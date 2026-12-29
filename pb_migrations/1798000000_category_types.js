/// <reference path="../pb_data/types.d.ts" />
// Adds category_data.types: each subcategory's spending type for the
// "Core vs Nice-to-have" report, as { subcategory: "core" | "nice" | "separate" | "transfer" }.
// Empty for existing categories (everything counts as nice-to-have until it's set).
migrate((app) => {
  const collection = app.findCollectionByNameOrId("category_data");
  if (collection.fields.getByName("types")) return;
  collection.fields.add(new JSONField({ name: "types", maxSize: 0 }));
  app.save(collection);
}, (app) => {
  const collection = app.findCollectionByNameOrId("category_data");
  collection.fields.removeByName("types");
  app.save(collection);
});
