"use strict";
//id,data  -- ga
module.exports = class DoubleKeyedMap {
    constructor() {
        //ga, id 1:n
        this.ga = new Map();
        //id, iobroker object 1:1
        this.data = new Map();
        //id, knx dp 1:1
        this.dp = new Map();
        //id, ga 1:1
        this.gaById = new Map();
    }

    //update or add
    set(id, ga, data) {
        this.removeFromGa(id);
        this.data.set(id, data);
        this.gaById.set(id, ga);
        this.ga.set(ga, this.ga.has(ga) ? this.ga.get(ga).concat(id) : [id]);
    }

    removeFromGa(id) {
        if (!this.gaById.has(id)) {
            return;
        }
        const ga = this.gaById.get(id);
        const ids = this.ga.get(ga).filter(other => other !== id);
        if (ids.length) {
            this.ga.set(ga, ids);
        } else {
            this.ga.delete(ga);
        }
        this.gaById.delete(id);
    }

    //only dp returns transformed value, hold a reference to it
    setDpById(id, dp) {
        this.dp.set(id, dp);
    }

    getDataById(id) {
        return this.data.get(id);
    }

    getIdsByGa(ga) {
        const ret = [];
        if (this.ga.size != 0 && this.ga.get(ga)) {
            let ids = this.ga.get(ga);
            //arrify string
            if (!Array.isArray(ids)) {
                ids = [ids];
            }
            for (const id of ids) {
                ret.push(id);
            }
        }
        return ret;
    }

    //depends on knx startup setDpById
    getDpById(id) {
        return this.dp.get(id);
    }

    //depends on knx startup setDpById
    getDpsByGa(ga) {
        const ret = [];
        if (this.ga.size != 0 && this.getIdsByGa(ga)) {
            for (const id of this.getIdsByGa(ga)) {
                ret.push(this.getDpById(id));
            }
        }
        return ret;
    }

    getDataByGa(ga) {
        const ret = [];
        if (this.ga.size != 0 && this.getIdsByGa(ga)) {
            for (const id of this.getIdsByGa(ga)) {
                ret.push(this.getDataById(id));
            }
        }
        return ret;
    }

    //key value is id
    [Symbol.iterator]() {
        const keys = Array.from(this.data.keys());
        let index = -1;
        return {
            next() {
                index++;
                if (index < keys.length) {
                    return { done: false, value: keys[index] };
                }
                return { done: true };
            },
        };
    }
};
