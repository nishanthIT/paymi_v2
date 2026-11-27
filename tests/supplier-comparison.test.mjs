import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPurchaseOptions } from '../src/features/compare/engine.ts';
import { formatProductPrice, positivePrice } from '../src/utils/price.ts';
import { productRow } from '../src/features/lists/local/model.ts';

const shop = overrides => ({ productAtShopId:'pas',shopId:'shop',shopName:'Bestway',shopAddress:null,shopMobile:null,price:0.6,effectivePrice:0.6,offerPrice:null,offerExpiryDate:null,hasActiveOffer:false,priceTiers:[],...overrides });
const options = shops => buildPurchaseOptions({ success:true, product:{ id:'product' },shops,bundles:[] });

test('Dhamecha current case total compares per retail unit against Bestway unit and case prices', () => {
  const result = options([
    shop({ shopId:'dh',productAtShopId:'dh',shopName:'Dhamecha',price:8.49,effectivePrice:4.79,offerPrice:4.79,unitsPerPack:12,pricedUnitSize:'120g',hasActiveOffer:true }),
    shop({ unitsPerPack:1, priceTiers:[{ quantity:12,price:6,packagingId:'case12' }] }),
  ]);
  assert.equal(result.length,3); assert.equal(result[0].shopName,'Dhamecha');
  assert.equal(result[0].unitsIncluded,12); assert.equal(result[0].packagePrice,4.79);
  assert.equal(result[0].effectiveUnitPrice,4.79/12); assert.match(result[0].label,/Case of 12/);
  assert.equal(result[1].effectiveUnitPrice,0.5); assert.match(result[1].label,/Case of 12/);
  assert.equal(result[1].hasActiveOffer,false); assert.equal(result[2].packagePrice,0.6);
});
test('null promotion metadata does not invent an offer label even when current differs from regular', () => {
  const [result] = options([shop({price:8.49,effectivePrice:4.79,unitsPerPack:12,isSupplierCurrentPrice:true})]);
  assert.equal(result.hasActiveOffer,false); assert.doesNotMatch(result.label,/offer/); assert.match(result.detail,/4.79/);
});
test('legacy quantity tiers remain quantities of the base priced pack', () => {
  const result = options([shop({ price:6,effectivePrice:6,unitsPerPack:12,priceTiers:[{quantity:2,price:10}] })]);
  assert.equal(result[0].unitsIncluded,24); assert.equal(result[0].effectiveUnitPrice,10/24);
});
test('ranking retains fractional pence until display formatting', () => {
  const result = options([shop({productAtShopId:'a',effectivePrice:5.99,unitsPerPack:12}),shop({productAtShopId:'b',effectivePrice:6,unitsPerPack:12})]);
  assert.equal(result[0].isBestValue,true); assert.equal(result[1].isBestValue,false);
});
test('an unknown Bestway original is not shown as a discount or zero reference price',()=>{
  const [result]=options([shop({price:null,effectivePrice:1.29})]);
  assert.match(result.detail,/1.29/);assert.doesNotMatch(result.detail,/Was|0.00/);assert.equal(result.hasActiveOffer,false);
});
test('mixed-product bundle requirements cannot become a standalone cheap option',()=>{
  const result=buildPurchaseOptions({success:true,product:{id:'product'},shops:[shop()],bundles:[{id:'mixed',shopId:'shop',buyItems:[{productId:'product',quantity:1},{productId:'other',quantity:1}],getItems:[{productId:'product',quantity:1}]}]});
  assert.equal(result.length,1);assert.equal(result[0].kind,'single');
});
test('zero and invalid prices never win comparison, including zero quantity tiers', () => {
  const result = options([
    shop({ productAtShopId: 'missing', price: 0, effectivePrice: 0, priceTiers: [{ quantity: 2, price: 0 }] }),
    shop({ productAtShopId: 'priced', price: 2, effectivePrice: 2 }),
    shop({ productAtShopId: 'invalid', price: null, effectivePrice: Infinity }),
  ]);
  assert.equal(result.length, 1); assert.equal(result[0].productAtShopId, 'priced'); assert.equal(result[0].isBestValue, true);
  assert.deepEqual(options([shop({ price: null, effectivePrice: 0 })]), []);
});
test('a zero offer falls back to regular, and a valid tier remains usable without a single price', () => {
  const result = options([shop({ price: 4, effectivePrice: 0, offerPrice: 0, hasActiveOffer: true })]);
  assert.equal(result[0].packagePrice, 4); assert.equal(result[0].hasActiveOffer, false);
  const tier = options([shop({ price: 0, effectivePrice: null, priceTiers: [{ quantity: 4, price: 6 }] })]);
  assert.equal(tier.length, 1); assert.equal(tier[0].kind, 'tier'); assert.equal(tier[0].effectiveUnitPrice, 1.5);
  assert.equal(tier[0].baselineSingleAtShop, null); assert.equal(tier[0].savingsPerUnit, 0);
});
test('unknown prices display clearly and local pending list items retain missing values', () => {
  for (const value of [0, '0', null, undefined, -2, Infinity, NaN, '']) {
    assert.equal(positivePrice(value), null); assert.equal(formatProductPrice(value), 'No price');
  }
  assert.equal(formatProductPrice('2.5'), '£2.50');
  const row = productRow({ id: 'p', title: 'Unpriced', lowestPrice: 0 }, 'local-item', {});
  assert.equal(row.lowestPrice, null); assert.equal(row.originalPrice, null);
});
