import React, { useState, useEffect, useRef } from 'react';
import { useDevice } from '../context/DeviceContext';
import { NoPhone } from '../components/NoPhone';
import { Empty } from '../components/ui';
import { MapPin, ExternalLink } from 'lucide-react';

export default function LocationPage() {
  const { selectedDeviceId, addListener, sendRaw, lastLocation } = useDevice();
  const [locData, setLocData] = useState(lastLocation);

  const mapContainerRef = useRef(null);
  const mapInstanceRef = useRef(null);
  const markerRef = useRef(null);
  const circleRef = useRef(null);

  const updateMapMarker = (loc) => {
    const L = window.L;
    if (!L || !mapInstanceRef.current || !loc || !loc.lat || !loc.lng) return;
    const latlng = [loc.lat, loc.lng];

    const phoneIcon = L.divIcon({
      html: '<svg width="32" height="32" viewBox="0 0 24 24" fill="currentColor"><path d="M12 22s7-6.6 7-12.2A7 7 0 0 0 5 9.8C5 15.4 12 22 12 22Z"/></svg>',
      iconSize: [32, 32],
      iconAnchor: [16, 29],
      className: 'pin',
    });

    if (!markerRef.current) {
      mapInstanceRef.current.setView(latlng, 15);
      markerRef.current = L.marker(latlng, { icon: phoneIcon })
        .addTo(mapInstanceRef.current);
    } else {
      markerRef.current.setLatLng(latlng);
      mapInstanceRef.current.panTo(latlng);
    }

    if (circleRef.current) {
      circleRef.current.remove();
      circleRef.current = null;
    }

    if (loc.accuracy) {
      circleRef.current = L.circle(latlng, {
        radius: loc.accuracy,
        color: '#ff6a1f',
        fillOpacity: 0.1,
        weight: 1.5,
      }).addTo(mapInstanceRef.current);
    }
  };

  // Initialize Leaflet map
  useEffect(() => {
    if (!mapContainerRef.current) return;
    const L = window.L;
    if (!L) return;

    if (!mapInstanceRef.current) {
      const map = L.map(mapContainerRef.current, { zoomControl: true }).setView([20, 0], 2);
      L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '© OpenStreetMap contributors',
        maxZoom: 19,
      }).addTo(map);
      mapInstanceRef.current = map;

      // If location is already known, center immediately
      if (lastLocation) {
        updateMapMarker(lastLocation);
      }
    }

    // Proactively request latest location from server
    if (sendRaw) {
      sendRaw({ type: 'get_location' });
    }

    return () => {
      if (mapInstanceRef.current) {
        mapInstanceRef.current.remove();
        mapInstanceRef.current = null;
        markerRef.current = null;
        circleRef.current = null;
      }
    };
  }, []);

  // Sync if lastLocation changes
  useEffect(() => {
    if (lastLocation) {
      setLocData(lastLocation);
      updateMapMarker(lastLocation);
    }
  }, [lastLocation]);

  // Handle incoming location events from phone
  useEffect(() => {
    return addListener((msg) => {
      if (msg.type === 'location') {
        setLocData(msg);
        updateMapMarker(msg);
      } else if (msg.type === 'phone_connected') {
        // The mount-time request is dropped if the socket wasn't registered yet.
        sendRaw({ type: 'get_location' });
      } else if (
        msg.type === 'phone_disconnected' ||
        (msg.type === 'device_offline' && (!msg.deviceId || msg.deviceId === selectedDeviceId))
      ) {
        setLocData(null);
        if (markerRef.current) {
          markerRef.current.remove();
          markerRef.current = null;
        }
        if (circleRef.current) {
          circleRef.current.remove();
          circleRef.current = null;
        }
        if (mapInstanceRef.current) {
          mapInstanceRef.current.setView([20, 0], 2);
        }
      }
    });
  }, [addListener, sendRaw, selectedDeviceId]);

  if (!selectedDeviceId) return <NoPhone />;

  const row = (label, value) => value != null && <><dt>{label}</dt><dd>{value}</dd></>;
  return (
    <div className="location">
      <div className="map" ref={mapContainerRef} />

      {locData ? (
        <div className="place">
          <dl>
            {row('Latitude', locData.lat?.toFixed(6))}
            {row('Longitude', locData.lng?.toFixed(6))}
            {row('Accurate to', locData.accuracy != null ? `${Math.round(locData.accuracy)} m` : null)}
            {row('Altitude', locData.altitude != null ? `${Math.round(locData.altitude)} m` : null)}
            {row('Updated', locData.timestamp ? new Date(locData.timestamp).toLocaleTimeString() : null)}
          </dl>
          <a className="btn" href={`https://www.google.com/maps?q=${locData.lat},${locData.lng}`} target="_blank" rel="noreferrer">
            Open in Google Maps <ExternalLink size={14} />
          </a>
        </div>
      ) : (
        <div className="over">
          <Empty icon={MapPin} title="Waiting for the phone’s location">
            If nothing happens, open the app on the phone and allow location.
          </Empty>
        </div>
      )}
    </div>
  );
}
