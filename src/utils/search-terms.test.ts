import { describe, expect, it } from "vitest"
import { searchTerms } from "./search-terms"

describe("searchTerms", () => {
	it("drops what upload titles add around the song name", () => {
		for (const query of [
			"Sorana Vex - Paper Moons (Official Music Video)",
			"Sorana Vex - Paper Moons [HD] official video",
			"Sorana Vex Paper Moons lyrics",
		]) {
			expect(searchTerms(query).text, query).toBe("sorana vex paper moons")
		}
	})

	it("keeps a query that is nothing but such words", () => {
		expect(searchTerms("lyrics").text).toBe("lyrics")
		expect(searchTerms("(Interlude)").text).toBe("interlude")
	})

	it("keeps brackets that are part of a name", () => {
		expect(searchTerms("f(x) Electric Shock").text).toBe("fx electric shock")
		expect(searchTerms("TOMBOY (여자)아이들").text).toBe("tomboy 여자아이들")
	})

	it("does not require the words that join credited names", () => {
		expect(searchTerms("Harbour by Lune feat. Ovid").prefixQuery).toBe(
			"'harbour':* & 'lune':* & 'ovid':*"
		)
		expect(searchTerms("and").prefixQuery).toBe("'and':*")
	})
})
