"use strict";

const { expect } = require("chai");
const DoubleKeyedMap = require("./doubleKeyedMap.js");

describe("DoubleKeyedMap", () => {
    it("keeps one entry per id when the same object is set again", () => {
        const map = new DoubleKeyedMap();
        map.set("a", "1/1/1", { v: 1 });
        map.set("a", "1/1/1", { v: 2 });
        expect(map.getIdsByGa("1/1/1")).to.deep.equal(["a"]);
        expect(map.getDataById("a")).to.deep.equal({ v: 2 });
    });

    it("moves an id to its new group address", () => {
        const map = new DoubleKeyedMap();
        map.set("a", "1/1/1", {});
        map.set("b", "1/1/1", {});
        map.set("a", "1/1/2", {});
        expect(map.getIdsByGa("1/1/1")).to.deep.equal(["b"]);
        expect(map.getIdsByGa("1/1/2")).to.deep.equal(["a"]);
    });
});
