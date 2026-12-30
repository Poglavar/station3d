// A tram the player drives through is told apart from one ahead, behind or on the other
// track, and gets its own materials back afterwards.

import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { isPassingThrough } from '../core/rail-pass-through.js';
import { passThroughSilhouetteMaterial, setPassThroughSilhouette } from '../scene/pass-through-silhouette.js';

const tram = (x, z, extra = {}) => ({ x, y: 0, z, fwdX: 0, fwdZ: 1, lengthM: 21, widthM: 2.4, heightM: 3.3, ...extra });

test('only a tram in the way of the ridden one is passed through', () => {
    const ridden = [tram(0, 0)];
    assert.equal(isPassingThrough(ridden, [tram(0, 10)]), true, 'overlapping');
    assert.equal(isPassingThrough(ridden, [tram(0, 10, { fwdZ: -1 })]), true, 'overlapping, oncoming');
    assert.equal(isPassingThrough(ridden, [tram(0, 30)]), false, '9 m ahead');
    assert.equal(isPassingThrough(ridden, [tram(3, 0)]), false, 'beside it, on the other track');
    assert.equal(isPassingThrough(ridden, [tram(0, 0, { y: 6 })]), false, 'on the bridge above');
    assert.equal(isPassingThrough([], [tram(0, 0)]), false, 'nothing is ridden');
});

test('one overlapping section is enough', () => {
    const sections = [tram(0, 40, { lengthM: 8 }), tram(0, 31, { lengthM: 8 }), tram(0, 13, { lengthM: 8 })];
    assert.equal(isPassingThrough([tram(0, 0)], sections), true);
    assert.equal(isPassingThrough([tram(0, 0)], sections.slice(0, 2)), false);
});

test('the silhouette does not flicker at the edge of the overlap', () => {
    const [ridden, other] = [[tram(0, 0)], [tram(0, 24)]];
    assert.equal(isPassingThrough(ridden, other, false), false);
    assert.equal(isPassingThrough(ridden, other, true), true);
    assert.equal(isPassingThrough(ridden, [tram(0, 26)], true), false);
});

test('a vehicle gets its own materials back after the silhouette', () => {
    const [paint, glass] = [new THREE.MeshBasicMaterial(), new THREE.MeshBasicMaterial()];
    const vehicle = new THREE.Group();
    const body = new THREE.Mesh(new THREE.BoxGeometry(), paint);
    const car = new THREE.Mesh(new THREE.BoxGeometry(), [paint, glass]);
    vehicle.add(body, car);
    setPassThroughSilhouette(vehicle, false);
    setPassThroughSilhouette(vehicle, true);
    setPassThroughSilhouette(vehicle, true);
    assert.equal(body.material, passThroughSilhouetteMaterial());
    assert.equal(car.material, passThroughSilhouetteMaterial());
    setPassThroughSilhouette(vehicle, false);
    assert.equal(body.material, paint);
    assert.deepEqual(car.material, [paint, glass]);
});
