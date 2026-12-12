"use strict";

const { expect } = require("chai");
const tools = require("./tools.js");

describe("tools.prepareSendValue", () => {
    it("parses a JSON string for an object DPT reported as basic (DPT232 RGB)", () => {
        const res = tools.prepareSendValue('{"red":50,"green":120,"blue":240}', "DPT232.600");
        expect(res).to.deep.equal({ value: { red: 50, green: 120, blue: 240 } });
    });

    it("parses a JSON string for a composite DPT", () => {
        const res = tools.prepareSendValue('{"decr_incr":1,"data":3}', "DPT3.007");
        expect(res.value).to.deep.equal({ decr_incr: 1, data: 3 });
    });

    it("converts the numeric raw value of DPT3", () => {
        expect(tools.prepareSendValue(11, "DPT3.007").value).to.deep.equal({ decr_incr: 1, data: 3 });
    });

    it("rejects a string that is no JSON for an object DPT", () => {
        expect(tools.prepareSendValue("abc", "DPT232.600").error).to.equal("unsupported value");
    });

    it("rejects an object that cannot be encoded", () => {
        expect(tools.prepareSendValue('{"red":50}', "DPT232.600").error).to.equal("encode error");
    });

    it("keeps string DPT values verbatim", () => {
        expect(tools.prepareSendValue("1.00", "DPT16.001").value).to.equal("1.00");
    });

    it("does not JSON-parse date DPTs", () => {
        const date = new Date(2026, 11, 12);
        expect(tools.prepareSendValue(date, "DPT11.001").value).to.equal(date);
    });

    it("reports an out-of-range BigInt as encode error instead of throwing", () => {
        expect(tools.prepareSendValue(2n ** 70n, "DPT29.010").error).to.equal("encode error");
        expect(tools.prepareSendValue(42n, "DPT29.010").value).to.equal(42n);
    });

    it("accepts falsy values that encode to valid bytes", () => {
        expect(tools.prepareSendValue(false, "DPT1.001").value).to.equal(false);
        expect(tools.prepareSendValue(0, "DPT5.001").value).to.equal(0);
        expect(tools.prepareSendValue({ red: 0, green: 0, blue: 0 }, "DPT232.600").error).to.equal(undefined);
    });
});

describe("tools.isStringDPT", () => {
    it("treats DPT24 as string DPT but not DPT240/244", () => {
        expect(tools.isStringDPT("DPT24.001")).to.equal(true);
        expect(tools.isStringDPT("DPT240.800")).to.equal(false);
        expect(tools.isStringDPT("DPT244.600")).to.equal(false);
    });
});

describe("tools.formatValue", () => {
    it("formats BigInt values without throwing", () => {
        expect(tools.formatValue(42n)).to.equal('"42n"');
        expect(tools.formatValue({ a: 1n })).to.equal('{"a":"1n"}');
    });
});
