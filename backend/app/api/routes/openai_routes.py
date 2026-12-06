from fastapi import APIRouter, HTTPException
from typing import List, Dict
from app.models.openai_config import OpenAIModel, AddModelRequest
from app.core.config import settings
import json
import httpx
import logging

logger = logging.getLogger(__name__)

router = APIRouter()

# Sentinel returned in place of real API keys; the UI echoes it back on edit,
# and add_model() treats it as "keep the existing key".
API_KEY_MASK = "***"

def _mask_keys(models: Dict[str, OpenAIModel]) -> Dict[str, OpenAIModel]:
    """Return copies with non-empty api_key values replaced by the mask."""
    return {
        name: (m.model_copy(update={"api_key": API_KEY_MASK}) if m.api_key else m)
        for name, m in models.items()
    }

def load_models() -> Dict[str, OpenAIModel]:
    """Load models from config file"""
    if not settings.MODELS_CONFIG_FILE.exists():
        return {}
    
    try:
        with open(settings.MODELS_CONFIG_FILE, 'r') as f:
            data = json.load(f)
            models = {}
            for name, model_data in data.items():
                # Skip comment entries (those starting with _)
                if name.startswith('_'):
                    continue
                # Skip if model_data is not a dict
                if not isinstance(model_data, dict):
                    continue
                try:
                    # Handle backward compatibility: if api_model is missing, use name
                    if 'api_model' not in model_data:
                        model_data['api_model'] = model_data.get('name', name)
                    models[name] = OpenAIModel(**model_data)
                except Exception as e:
                    logger.error("Error loading model '%s': %s", name, e)
            return models
    except Exception as e:
        logger.error("Error loading models file: %s", e)
        return {}

def save_models(models: Dict[str, OpenAIModel]):
    """Save models to config file"""
    try:
        with open(settings.MODELS_CONFIG_FILE, 'w') as f:
            data = {
                name: model.model_dump()
                for name, model in models.items()
            }
            json.dump(data, f, indent=4)
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Error saving models: {str(e)}")

@router.get("/models", response_model=Dict[str, OpenAIModel])
async def get_models():
    """Get all configured OpenAI models (API keys are masked)"""
    return _mask_keys(load_models())

@router.post("/models")
async def add_model(request: AddModelRequest):
    """Add or update an OpenAI model configuration"""
    try:
        models = load_models()
        
        # If the client echoed back the mask (UI edit without retyping the key),
        # preserve the stored key instead of overwriting it with the sentinel.
        api_key = request.api_key
        if api_key == API_KEY_MASK:
            existing = models.get(request.model_name)
            api_key = existing.api_key if existing else None

        new_model = OpenAIModel(
            name=request.model_name,
            api_model=request.api_model,
            voices=request.voices,
            base_url=request.base_url,
            api_key=api_key
        )
        
        models[request.model_name] = new_model
        save_models(models)
        
        return {
            "message": "Model added successfully",
            # Never echo the raw key back to clients.
            "model": _mask_keys({new_model.name: new_model})[new_model.name]
        }
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))

@router.delete("/models/{model_name}")
async def delete_model(model_name: str):
    """Delete a model configuration"""
    try:
        models = load_models()
        
        if model_name not in models:
            raise HTTPException(status_code=404, detail="Model not found")
        
        del models[model_name]
        save_models(models)
        
        return {"message": "Model deleted successfully", "model_name": model_name}
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))

@router.get("/models/{model_name}/voices", response_model=List[str])
async def get_model_voices(model_name: str):
    """Get available voices, using configured voices if live discovery is unavailable."""
    models = load_models()

    if model_name not in models:
        raise HTTPException(status_code=404, detail="Model not found")

    model = models[model_name]
    manual_voices = model.voices or []
    base_url = (model.base_url or '').rstrip('/')
    if not base_url:
        return manual_voices

    headers = {"Authorization": f"Bearer {model.api_key}"} if model.api_key else None
    async with httpx.AsyncClient(timeout=10) as client:
        for endpoint in ("/voices", "/audio/voices"):
            try:
                resp = await client.get(f"{base_url}{endpoint}", headers=headers)
                resp.raise_for_status()
                data = resp.json()
            except (httpx.HTTPError, ValueError) as error:
                logger.debug("Voice discovery failed for %s%s: %s", base_url, endpoint, error)
                continue

            entries = data.get("voices", data.get("data")) if isinstance(data, dict) else None
            if not isinstance(entries, list):
                continue
            voices = [
                entry if isinstance(entry, str) else entry.get("id")
                for entry in entries
                if isinstance(entry, str) or isinstance(entry, dict)
            ]
            voices = [voice for voice in voices if isinstance(voice, str) and voice]
            if voices:
                return voices

    return manual_voices
