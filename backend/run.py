#!/usr/bin/env python3
"""
Run the audiobook server
"""
import uvicorn
from app.core.config import settings
from app.main import app

if __name__ == "__main__":
    # Reload only in DEBUG mode (set DEBUG=true via env/.env for development).
    uvicorn.run(
        "app.main:app",
        host=settings.HOST,
        port=settings.PORT,
        reload=settings.DEBUG,
    )
