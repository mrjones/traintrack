import * as Immutable from 'immutable';

import { StationPageQueryParams } from '../src/station-view';
import { TrainItineraryQueryParams } from '../src/train-itinerary';

describe("StationPageQueryParams", () => {
  it("parses a single highlighted train", () => {
    expect(StationPageQueryParams.parseFrom("?highlight=A").highlightedTrains)
      .toEqual(Immutable.Set.of("A"));
  });

  it("parses comma-separated highlighted trains", () => {
    expect(StationPageQueryParams.parseFrom("?highlight=A,B").highlightedTrains)
      .toEqual(Immutable.Set.of("A", "B"));
  });

  it("keeps every value of a repeated highlight key", () => {
    // query-string 10 collects repeated keys into an array; 8 kept only the last.
    expect(StationPageQueryParams.parseFrom("?highlight=A&highlight=B").highlightedTrains)
      .toEqual(Immutable.Set.of("A", "B"));
  });

  it("round-trips through asParams", () => {
    let params = StationPageQueryParams.parseFrom("?highlight=A,B");
    expect(params.asParams()).toEqual(Immutable.Set.of("highlight=A,B"));
  });
});

describe("TrainItineraryQueryParams", () => {
  it("parses comma-separated highlighted stations", () => {
    expect(TrainItineraryQueryParams.parseFrom("?highlight=028,293").highlightedStations)
      .toEqual(Immutable.Set.of("028", "293"));
  });
});
