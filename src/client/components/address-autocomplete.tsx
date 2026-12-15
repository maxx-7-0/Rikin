import { useEffect, useRef, useState } from "preact/hooks";
import { MapPin, Search, CheckCircle2, Loader2 } from "lucide-preact";
import { api } from "../api";
import {
  canUseGoogleMapsJs,
  GMP_ATTRIBUTION_ID,
  loadPlacesLibrary,
  notifyGmpQuotaExceeded,
  refreshMapConfig,
} from "../maps/google-loader";

export interface SelectedAddress {
  address: string;
  street?: string;
  city?: string;
  state?: string;
  zip?: string;
  lat: number | null;
  lng: number | null;
  place_id: string;
}

interface SuggestionItem {
  id: string;
  mainText: string;
  secondaryText: string;
  fullText: string;
  street?: string;
  city?: string;
  state?: string;
  zip?: string;
  lat?: number | null;
  lng?: number | null;
  place_id?: string;
  rawPrediction?: google.maps.places.PlacePrediction;
}

export function AddressAutocomplete({
  id,
  name,
  value,
  onChange,
  onSelect,
  placeholder = "123 Main St, Austin, TX",
  coords,
  disabled = false,
}: {
  id?: string;
  name?: string;
  value: string;
  onChange: (value: string) => void;
  onSelect: (result: SelectedAddress) => void;
  placeholder?: string;
  coords?: { lat?: number | null; lng?: number | null };
  disabled?: boolean;
}) {
  const [suggestions, setSuggestions] = useState<SuggestionItem[]>([]);
  const [open, setOpen] = useState(false);
  const [geocoding, setGeocoding] = useState(false);
  const [geoStatus, setGeoStatus] = useState<string | null>(null);
  const debounceRef = useRef<number | null>(null);
  const searchSeqRef = useRef(0);
  const placesLibRef = useRef<google.maps.PlacesLibrary | null>(null);
  const sessionTokenRef = useRef<google.maps.places.AutocompleteSessionToken | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void refreshMapConfig();
    const onOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onOutside);
    return () => {
      document.removeEventListener("mousedown", onOutside);
      if (debounceRef.current) window.clearTimeout(debounceRef.current);
    };
  }, []);

  const ensureSessionToken = (lib: google.maps.PlacesLibrary) => {
    if (!sessionTokenRef.current) {
      sessionTokenRef.current = new lib.AutocompleteSessionToken();
    }
    return sessionTokenRef.current;
  };

  const fetchOsmSuggestions = async (queryText: string, seq: number) => {
    try {
      const res = await api<{
        provider: string;
        suggestions: Array<{
          id: string;
          mainText: string;
          secondaryText: string;
          fullText: string;
          street: string;
          city: string;
          state: string;
          zip: string;
          lat: number;
          lng: number;
          place_id: string;
        }>;
      }>("GET", `/api/geo/search?q=${encodeURIComponent(queryText)}`);
      if (seq !== searchSeqRef.current) return;
      const mapped: SuggestionItem[] = (res.suggestions || []).slice(0, 5).map((s) => ({
        id: s.id,
        mainText: s.mainText,
        secondaryText: s.secondaryText,
        fullText: s.fullText,
        street: s.street,
        city: s.city,
        state: s.state,
        zip: s.zip,
        lat: s.lat,
        lng: s.lng,
        place_id: s.place_id,
      }));
      setSuggestions(mapped);
      setOpen(mapped.length > 0);
    } catch {
      if (seq === searchSeqRef.current) {
        setSuggestions([]);
        setOpen(false);
      }
    }
  };

  const handleInput = (nextValue: string) => {
    onChange(nextValue);
    setGeoStatus(null);
    if (debounceRef.current) window.clearTimeout(debounceRef.current);

    if (nextValue.trim().length < 3) {
      searchSeqRef.current++;
      setSuggestions([]);
      setOpen(false);
      return;
    }

    const useGoogle = canUseGoogleMapsJs();
    const delayMs = useGoogle ? 300 : 450;

    debounceRef.current = window.setTimeout(async () => {
      const seq = ++searchSeqRef.current;
      const trimmed = nextValue.trim();

      if (canUseGoogleMapsJs()) {
        const lib = placesLibRef.current || (await loadPlacesLibrary());
        if (lib) {
          placesLibRef.current = lib;
          try {
            const token = ensureSessionToken(lib);
            const request = {
              input: trimmed,
              sessionToken: token,
              includedPrimaryTypes: ["street_address", "premise", "subpremise", "route", "establishment"],
              internalUsageAttributionIds: [GMP_ATTRIBUTION_ID],
            } as unknown as google.maps.places.AutocompleteRequest;
            const { suggestions: raw } = await lib.AutocompleteSuggestion.fetchAutocompleteSuggestions(request);
            if (seq !== searchSeqRef.current) return;
            const mapped: SuggestionItem[] = (raw || [])
              .filter((s) => Boolean(s.placePrediction))
              .slice(0, 5)
              .map((s) => {
                const p = s.placePrediction!;
                return {
                  id: p.placeId || p.text.text,
                  mainText: p.mainText?.text || p.text.text,
                  secondaryText: p.secondaryText?.text || "",
                  fullText: p.text.text,
                  rawPrediction: p,
                };
              });
            setSuggestions(mapped);
            setOpen(mapped.length > 0);
            return;
          } catch (err) {
            const msg = String(err || "");
            if (msg.includes("OVER_QUERY_LIMIT") || msg.includes("RESOURCE_EXHAUSTED") || msg.includes("quota")) {
              notifyGmpQuotaExceeded();
            }
          }
        }
      }

      // Default (and fallback): free OpenStreetMap Nominatim address search
      if (navigator.onLine) {
        await fetchOsmSuggestions(trimmed, seq);
      }
    }, delayMs);
  };

  const handlePickSuggestion = async (item: SuggestionItem) => {
    setOpen(false);
    setSuggestions([]);
    onChange(item.fullText);

    if (item.rawPrediction) {
      setGeocoding(true);
      try {
        const place = item.rawPrediction.toPlace();
        await place.fetchFields({
          fields: ["id", "formattedAddress", "location", "addressComponents"],
        });
        // Rotate session token after Place Details completes per Google Places billing guidelines
        sessionTokenRef.current = null;

        let streetNumber = "";
        let route = "";
        let city = "";
        let state = "";
        let zip = "";

        for (const comp of place.addressComponents || []) {
          const types = comp.types || [];
          if (types.includes("street_number")) streetNumber = comp.longText || comp.shortText || "";
          else if (types.includes("route")) route = comp.longText || comp.shortText || "";
          else if (types.includes("locality") || types.includes("sublocality")) city = city || comp.longText || "";
          else if (types.includes("administrative_area_level_1")) state = comp.shortText || comp.longText || "";
          else if (types.includes("postal_code")) zip = comp.longText || comp.shortText || "";
        }

        const street = [streetNumber, route].filter(Boolean).join(" ") || item.mainText;
        const formatted = place.formattedAddress || item.fullText;
        const lat = place.location ? place.location.lat() : null;
        const lng = place.location ? place.location.lng() : null;
        onChange(formatted);
        onSelect({
          address: formatted,
          street,
          city,
          state,
          zip,
          lat,
          lng,
          place_id: place.id || "",
        });
        if (lat != null && lng != null) {
          setGeoStatus("Pinned");
        }
      } catch (err) {
        const msg = String(err || "");
        if (msg.includes("OVER_QUERY_LIMIT") || msg.includes("RESOURCE_EXHAUSTED") || msg.includes("quota")) {
          notifyGmpQuotaExceeded();
        }
        await handleFallbackGeocode(item.fullText);
      } finally {
        setGeocoding(false);
      }
      return;
    }

    // Free OpenStreetMap Nominatim suggestion already includes structured fields & coordinates
    onSelect({
      address: item.fullText,
      street: item.street || item.mainText,
      city: item.city || "",
      state: item.state || "",
      zip: item.zip || "",
      lat: item.lat ?? null,
      lng: item.lng ?? null,
      place_id: item.place_id || "",
    });
    if (item.lat != null && item.lng != null) {
      setGeoStatus("Pinned");
    }
  };

  const handleFallbackGeocode = async (queryText?: string) => {
    const addr = (queryText ?? value).trim();
    if (addr.length < 3 || geocoding) return;
    setGeocoding(true);
    setGeoStatus(null);
    try {
      const res = await api<{
        found: boolean;
        lat: number | null;
        lng: number | null;
        place_id: string;
        formatted_address?: string;
        quotaExceeded?: boolean;
      }>("POST", "/api/geo/geocode", { address: addr });
      if (res.quotaExceeded) notifyGmpQuotaExceeded();
      if (res.found && res.lat != null && res.lng != null) {
        onSelect({
          address: addr,
          lat: res.lat,
          lng: res.lng,
          place_id: res.place_id || "",
        });
        setGeoStatus("Pinned");
      } else {
        setGeoStatus("Not found");
      }
    } catch {
      setGeoStatus("Offline");
    } finally {
      setGeocoding(false);
    }
  };

  const hasCoords = coords?.lat != null && coords?.lng != null;

  return (
    <div class="addr-autocomplete" ref={containerRef}>
      <div class="addr-input-row">
        <input
          id={id}
          name={name}
          type="text"
          value={value}
          disabled={disabled}
          autoComplete="off"
          placeholder={placeholder}
          onInput={(e) => !disabled && handleInput((e.target as HTMLInputElement).value)}
          onFocus={() => {
            if (!disabled && suggestions.length > 0) setOpen(true);
          }}
        />
        <button
          type="button"
          class="btn btn-sm addr-pin-btn"
          onClick={() => void handleFallbackGeocode()}
          disabled={disabled || geocoding || value.trim().length < 3}
          title="Verify and geocode address coordinates"
        >
          {geocoding ? <Loader2 size={14} class="spin" /> : hasCoords ? <CheckCircle2 size={14} /> : <Search size={14} />}
          <span>{geocoding ? "Locating..." : hasCoords ? "Pinned" : "Locate"}</span>
        </button>
      </div>

      {(hasCoords || geoStatus) && (
        <div class="addr-geo-meta">
          <MapPin size={12} />
          {hasCoords ? (
            <span class="tabular-nums">
              {coords!.lat!.toFixed(5)}, {coords!.lng!.toFixed(5)}
            </span>
          ) : (
            <span>{geoStatus}</span>
          )}
        </div>
      )}

      {open && suggestions.length > 0 && (
        <div class="addr-suggestions" role="listbox">
          {suggestions.map((item) => (
            <button
              key={item.id}
              type="button"
              role="option"
              class="addr-suggestion-item"
              onClick={() => void handlePickSuggestion(item)}
            >
              <MapPin size={14} />
              <span class="addr-suggestion-text">
                <strong>{item.mainText}</strong>
                {item.secondaryText && <small>{item.secondaryText}</small>}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
